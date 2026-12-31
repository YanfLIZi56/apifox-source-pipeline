#!/usr/bin/env node
/**
 * 校验 .apifox-agent 工作区产物：JSON Schema + 跨文件交叉引用 + 证据完整性 + 变量依赖 + 鉴权注入。
 * 用法: node <skill>/scripts/validate.mjs [.apifox-agent] [--quiet]
 * 退出码: 0 通过（可有警告）；1 有错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateSchema } from './lib/schema.mjs';
import { scenarioFiles, parseArgs, readJson, loadSchemas, collectTemplates, nonEmptyStringArray, printErrors, resolveFieldAnalysis } from './lib/common.mjs';

export function validateWorkspace(workspaceDir, { quiet = false } = {}) {
  const ws = path.resolve(workspaceDir);
  const errors = [], warnings = [];
  const summary = { endpoints: 0, models: 0, authSchemes: 0, requestBodyOperations: 0, includedFields: 0, excludedFields: 0, testCases: 0, skipped: 0, scenarioName: null, scenarioSteps: 0 };
  const schemas = loadSchemas();
  if (!fs.existsSync(ws)) {
    return { workspace: ws, errors: [`工作区不存在：${ws}`], warnings, summary };
  }
  const read = (name, required) => {
    const file = path.join(ws, name);
    if (!fs.existsSync(file)) { if (required) errors.push(`缺少必需文件 ${name}`); return null; }
    try { return readJson(file); } catch (e) { errors.push(`${name}: ${e.message}`); return null; }
  };
  const schemaCheck = (schemaName, file, data) => {
    for (const e of validateSchema(data, schemas[schemaName])) errors.push(`${file} → ${e}`);
  };

  /* ---------- config ---------- */
  const config = read('config.json', true);
  if (!config) return { workspace: ws, errors, warnings, summary };
  schemaCheck('config', 'config.json', config);

  /* ---------- 三个必需分析产物 ---------- */
  const inventory = read('analysis/inventory.json', true);
  const auth = read('analysis/auth-analysis.json', true);
  const fieldAnalysis = read('analysis/field-analysis.json', true);
  if (!inventory || !auth || !fieldAnalysis) return { workspace: ws, errors, warnings, summary };
  schemaCheck('inventory', 'analysis/inventory.json', inventory);
  schemaCheck('auth-analysis', 'analysis/auth-analysis.json', auth);
  schemaCheck('field-analysis', 'analysis/field-analysis.json', fieldAnalysis);

  /* ---------- inventory ---------- */
  const models = inventory.models && typeof inventory.models === 'object' ? inventory.models : {};
  const endpoints = Array.isArray(inventory.endpoints) ? inventory.endpoints : [];
  const endpointsByKey = new Map();
  summary.models = Object.keys(models).length;
  for (const [name, model] of Object.entries(models)) {
    const seen = new Set();
    for (const field of Array.isArray(model?.fields) ? model.fields : []) {
      if (!field?.name) continue;
      if (seen.has(field.name)) errors.push(`inventory.models.${name}: 字段 ${field.name} 重复`);
      seen.add(field.name);
    }
  }
  summary.endpoints = endpoints.length;
  for (const ep of endpoints) {
    if (!ep || typeof ep !== 'object') continue;
    const key = ep.operationKey;
    if (key !== `${ep.method} ${ep.path}`) errors.push(`inventory: operationKey "${key}" 与 ${ep.method} ${ep.path} 不一致`);
    if (endpointsByKey.has(key)) errors.push(`inventory: operationKey 重复：${key}`);
    endpointsByKey.set(key, ep);
    const seenParams = new Set();
    const placeholders = new Set(Array.from(String(ep.path).matchAll(/\{([^{}]+)\}/g), match => match[1]));
    for (const p of ep.params || []) {
      const pk = `${p.in}:${p.in === 'header' ? String(p.name).toLowerCase() : p.name}`;
      if (seenParams.has(pk)) errors.push(`inventory ${key}: 参数 ${pk} 重复`);
      seenParams.add(pk);
      if (p.in === 'path' && (!placeholders.has(p.name) || p.required === false)) errors.push(`inventory ${key}: 路径参数 ${p.name} 必须匹配占位符且必填`);
    }
    for (const name of placeholders) if (!seenParams.has(`path:${name}`)) errors.push(`inventory ${key}: 缺少路径参数 ${name}`);
    if (!nonEmptyStringArray(ep.sourceRefs)) errors.push(`inventory ${key}: 缺少 sourceRefs（每个 endpoint 至少一条源码证据，如 文件:行号）`);
    const modelName = ep.requestBody?.model;
    if (ep.requestBody && modelName && !models[modelName]) errors.push(`inventory ${key}: requestBody.model "${modelName}" 不在 models 中`);
    if (ep.requestBody) summary.requestBodyOperations++;
  }

  /* ---------- auth-analysis ---------- */
  const schemes = Array.isArray(auth.schemes) ? auth.schemes : [];
  const schemeMap = new Map();
  for (const sc of schemes) {
    if (!sc || typeof sc !== 'object') continue;
    if (schemeMap.has(sc.id)) errors.push(`auth-analysis: scheme id 重复：${sc.id}`);
    schemeMap.set(sc.id, sc);
    for (const op of sc.issuedBy || []) if (!endpointsByKey.has(op)) errors.push(`auth-analysis ${sc.id}: issuedBy 引用了不存在的接口 ${op}`);
    if (!nonEmptyStringArray(sc.evidence) && !nonEmptyStringArray(sc.guard?.evidence)) errors.push(`auth-analysis ${sc.id}: 缺少 evidence（guard.evidence 或 scheme.evidence 至少一处）`);
    const issue = sc.issue || {};
    const items = [...(issue.body || []), ...(issue.cookies || []), ...(issue.headers || [])];
    if (!items.length) errors.push(`auth-analysis ${sc.id}: issue 至少要描述一个凭证来源（body / cookies / headers）`);
    for (const it of issue.body || []) if (!it.path) errors.push(`auth-analysis ${sc.id}: body 凭证 ${it.variable} 缺少 path（如 $.data.access_token）`);
    for (const it of [...(issue.cookies || []), ...(issue.headers || [])]) if (!it.name) errors.push(`auth-analysis ${sc.id}: 凭证 ${it.variable} 缺少 name（Cookie/Header 名）`);
    if (sc.confidence === 'low' && !(auth.probe && auth.probe.performed)) warnings.push(`auth-analysis ${sc.id}: confidence=low 且尚未做过正向登录探测，建议在测试环境验证`);
  }
  summary.authSchemes = schemes.length;
  for (const ep of endpoints) {
    if (ep.authSchemeId && !schemeMap.has(ep.authSchemeId)) errors.push(`inventory ${ep.operationKey}: authSchemeId "${ep.authSchemeId}" 不存在于 auth-analysis`);
  }

  /* ---------- field-analysis ---------- */
  const faOps = Array.isArray(fieldAnalysis.operations) ? fieldAnalysis.operations : [];
  const faResolved = resolveFieldAnalysis(inventory, fieldAnalysis);
  for (const issue of faResolved.defaultIssues) errors.push(`field-analysis: ${issue}`);
  const defaultsForModel = faResolved.defaultsFor;
  const faMap = new Map();
  for (const op of faOps) {
    if (!op || typeof op !== 'object') continue;
    if (faMap.has(op.operation)) errors.push(`field-analysis: operation 重复：${op.operation}`);
    faMap.set(op.operation, op);
    const ep = endpointsByKey.get(op.operation);
    if (!ep) { errors.push(`field-analysis: 引用了 inventory 中不存在的接口 ${op.operation}`); continue; }
    if (!ep.requestBody) { errors.push(`field-analysis ${op.operation}: 该接口在 inventory 中没有 requestBody`); continue; }
    if (op.model && ep.requestBody.model && op.model !== ep.requestBody.model) errors.push(`field-analysis ${op.operation}: model "${op.model}" 与 inventory 的 "${ep.requestBody.model}" 不一致`);
  }
  for (const ep of endpoints) {
    if (ep.requestBody && !faMap.has(ep.operationKey)) errors.push(`field-analysis: 缺少接口 ${ep.operationKey} 的请求体字段分析`);
  }

  function typeCompat(raw, f, where) {
    if (!raw) return;
    if (raw.type === 'unknown' || raw.type === f.type) return;
    if (raw.type === 'string' && f.type === 'file') return;
    errors.push(`${where}: 分析类型 ${f.type} 与 inventory 源码类型 ${raw.type}${raw.model ? '<' + raw.model + '>' : ''} 不兼容`);
  }
  function validateExcluded(excluded, rawFields, where) {
    const names = new Set();
    if (excluded == null) return names;
    if (!Array.isArray(excluded)) { errors.push(`${where}: excluded 必须是数组`); return names; }
    for (const ex of excluded) {
      if (!ex || typeof ex !== 'object') continue;
      if (names.has(ex.name)) errors.push(`${where}: excluded 字段 ${ex.name} 重复`);
      names.add(ex.name);
      if (rawFields && !rawFields.has(ex.name)) errors.push(`${where}: excluded 字段 ${ex.name} 不在源码模型字段中`);
      if (!nonEmptyStringArray(ex.evidence)) errors.push(`${where}: 排除字段 ${ex.name} 缺少 evidence`);
      summary.excludedFields++;
    }
    return names;
  }
  function validateArrayItems(f, raw, where) {
    const items = f.items;
    if (!items || typeof items !== 'object' || !items.type) { errors.push(`${where}: 数组字段必须提供 items（至少含 type）`); return; }
    if (!['string', 'integer', 'number', 'boolean', 'array', 'object', 'file'].includes(items.type)) {
      errors.push(`${where}.items: type "${items.type}" 非法`);
      return;
    }
    const rawItems = raw?.items || {};
    if (rawItems.type && rawItems.type !== 'unknown' && rawItems.type !== items.type && !(rawItems.type === 'string' && items.type === 'file')) {
      errors.push(`${where}.items: 分析类型 ${items.type} 与源码 ${rawItems.type} 不兼容`);
    }
    if (items.type === 'object') {
      const childModel = items.model || rawItems.model || f.model || null;
      if (childModel || Array.isArray(items.fields) || Array.isArray(items.excluded)) {
        validateFields(items.fields || [], items.excluded || [], childModel, `${where}[]`, defaultsForModel(childModel));
      } else {
        errors.push(`${where}: 对象数组必须提供 items.fields / items.excluded 做字段裁决`);
      }
    }
  }
  function validateFields(fields, excluded, modelName, where, defaultsNames) {
    const model = modelName ? models[modelName] : null;
    if (modelName && !model) errors.push(`${where}: inventory.models 缺少模型 ${modelName}`);
    const rawFields = model ? new Map((model.fields || []).map((f) => [f.name, f])) : null;
    const included = new Set();
    if (fields != null && !Array.isArray(fields)) { errors.push(`${where}: fields 必须是数组`); return; }
    for (const f of fields || []) {
      if (!f || typeof f !== 'object') continue;
      if (included.has(f.name)) errors.push(`${where}: 字段 ${f.name} 重复`);
      included.add(f.name);
      if (!nonEmptyStringArray(f.evidence)) errors.push(`${where}: 字段 ${f.name} 缺少 evidence（必须能回溯到源码）`);
      summary.includedFields++;
      const raw = rawFields?.get(f.name);
      if (rawFields && !raw) errors.push(`${where}: 输出字段 ${f.name} 不在 inventory.models.${modelName} 中（不能编造字段）`);
      if (raw) typeCompat(raw, f, `${where}.${f.name}`);
      if (f.type === 'object') {
        const childModel = f.model || raw?.model || null;
        if (childModel || Array.isArray(f.fields) || Array.isArray(f.excluded)) {
          validateFields(f.fields || [], f.excluded || [], childModel, `${where}.${f.name}`, defaultsForModel(childModel));
        } else {
          warnings.push(`${where}.${f.name}: 对象字段没有 fields，OpenAPI 只能写 object`);
        }
      } else if (f.type === 'array') {
        validateArrayItems(f, raw, `${where}.${f.name}`);
      }
    }
    const excludedNames = validateExcluded(excluded, rawFields, where);
    for (const n of included) if (excludedNames.has(n)) errors.push(`${where}: 字段 ${n} 同时出现在 fields 与 excluded`);
    const effExcluded = new Set([...excludedNames, ...(defaultsNames || [])]);
    if (rawFields) {
      for (const rawName of rawFields.keys()) {
        if (included.has(rawName)) continue;
        if (!effExcluded.has(rawName)) errors.push(`${where}: 模型 ${modelName} 的字段 ${rawName} 没有被裁决（必须出现在 fields / excluded / exclusionDefaults）`);
        else if (!excludedNames.has(rawName)) summary.excludedFields++;
      }
    }
  }
  for (const op of faOps) {
    if (!op || typeof op !== 'object') continue;
    const ep = endpointsByKey.get(op.operation);
    if (!ep || !ep.requestBody) continue;
    const modelName = op.model || ep.requestBody.model || null;
    const r = faResolved.ops.get(op.operation);
    validateFields(r?.fields || [], op.excluded || [], modelName, `field-analysis ${op.operation}`, r?.defaultsNames);
  }

  /* ---------- 可选：tests/design.json ---------- */
  const tests = read('tests/design.json', false);
  if (tests) {
    schemaCheck('test-design', 'tests/design.json', tests);
    const vars = new Set((Array.isArray(tests.variables) ? tests.variables : []).map((v) => v && v.name).filter(Boolean));
    const ids = new Set();
    for (const tc of Array.isArray(tests.testCases) ? tests.testCases : []) {
      if (!tc || typeof tc !== 'object') continue;
      summary.testCases++;
      if (ids.has(tc.id)) errors.push(`tests/design.json: 用例 id 重复：${tc.id}`);
      ids.add(tc.id);
      if (!endpointsByKey.has(tc.operation)) errors.push(`tests/design.json ${tc.id}: 接口不存在 ${tc.operation}`);
      if (tc.auth?.scheme && !schemeMap.has(tc.auth.scheme)) errors.push(`tests/design.json ${tc.id}: auth.scheme "${tc.auth.scheme}" 不存在`);
      const reqTpl = collectTemplates(tc.request, new Set());
      for (const name of reqTpl) if (!vars.has(name)) errors.push(`tests/design.json ${tc.id}: request 引用了不可用变量 {{${name}}}（request 只能使用顶层 variables；本用例 extract 的变量要等响应返回后才产生）`);
      const allowedInAssertions = new Set([...vars, ...(tc.extract || []).map((e) => e.variable)]);
      const assertTpl = new Set();
      for (const a of tc.expect?.assertions || []) collectTemplates(a.value, assertTpl);
      for (const name of assertTpl) if (!allowedInAssertions.has(name)) errors.push(`tests/design.json ${tc.id}: 断言引用了未声明变量 {{${name}}}（请在顶层 variables 声明，或在本用例 extract 中提取）`);
    }
    for (const sk of Array.isArray(tests.skipped) ? tests.skipped : []) {
      summary.skipped++;
      if (!endpointsByKey.has(sk.operation)) errors.push(`tests/design.json skipped: 接口不存在 ${sk.operation}`);
    }
  }

  const scenarios = new Map();
  const scenarioIds = new Set();
  for (const file of scenarioFiles(ws)) {
    const scenario = read(file, true);
    schemaCheck('scenario-design', file, scenario);
    if (!scenario) continue;
    scenarios.set(file, scenario);
    const id = scenario.id ?? `scenario-${path.basename(file, '.json').replace(/^design-?/, '') || 'main'}`;
    if (scenarioIds.has(id)) errors.push(`${file}: 场景 id 重复：${id}`);
    scenarioIds.add(id);
    const steps = Array.isArray(scenario.steps) ? scenario.steps : [];
    summary.scenarioSteps += steps.length;
    const stepIds = new Set();
    const available = new Set((Array.isArray(scenario.variables) ? scenario.variables : []).map((v) => v && v.name).filter(Boolean));
    for (const st of steps) {
      if (!st || typeof st !== 'object') continue;
      if (stepIds.has(st.id)) errors.push(`${file}: 步骤 id 重复：${st.id}`);
      stepIds.add(st.id);
      const ep = endpointsByKey.get(st.operation);
      if (!ep) errors.push(`${file} 步骤 ${st.id}: 接口不存在 ${st.operation}`);
      const where = `${file} 步骤 ${st.id}(${st.name || ''})`;
      // 1) 模板变量必须先有来源
      const tpl = collectTemplates(st.request, new Set());
      for (const name of tpl) if (!available.has(name)) errors.push(`${where}: 引用了尚未提取的变量 {{${name}}}`);
      // 2) 受保护接口的鉴权注入必须与 auth-analysis 一致
      const declared = st.auth?.scheme || null;
      const schemeId = declared || ep?.authSchemeId || null;
      if (ep?.authSchemeId && declared && declared !== ep.authSchemeId) errors.push(`${where}: auth.scheme=${declared} 与 inventory.authSchemeId=${ep.authSchemeId} 不一致`);
      if (schemeId) {
        const sc = schemeMap.get(schemeId);
        if (!sc) errors.push(`${where}: auth scheme "${schemeId}" 不存在于 auth-analysis`);
        else {
          const cred = sc.guard?.credential;
          if (!cred) errors.push(`${where}: auth-analysis.${schemeId} 没有 guard.credential`);
          else {
            const req = st.request || {};
            const bag = cred.in === 'header' ? req.headers : cred.in === 'cookie' ? req.cookies : req.query;
            const val = bag && typeof bag === 'object' ? bag[cred.name] : undefined;
            const cookieJarOk = cred.in === 'cookie' && st.auth?.cookieJar === true;
            if (val === undefined && !cookieJarOk) {
              errors.push(`${where}: 按 auth-analysis.${schemeId} 需在 ${cred.in} 注入 ${cred.name}（参考值格式 ${cred.prefix || ''}{{token}}）`);
            } else if (val !== undefined) {
              const sv = String(val);
              if (cred.prefix && !sv.startsWith(cred.prefix)) errors.push(`${where}: ${cred.in} ${cred.name} 的值应以 "${cred.prefix}" 开头（auth-analysis.${schemeId}）`);
            }
          }
        }
      }
      // 3) 本步骤提取的变量，后续步骤才可用
      for (const ex of st.extract || []) {
        if (typeof ex?.variable === 'string' && ex.variable.trim()) available.add(ex.variable);
      }
    }
  }

  const scenario = scenarios.get('scenarios/design.json') ?? null;
  summary.scenarioName = scenarios.size > 1 ? `共 ${scenarios.size} 个` : scenarios.values().next().value?.name || null;
  if (!quiet) {
    printErrors('校验失败', errors, warnings);
  }
  return { workspace: ws, errors, warnings, summary, config, inventory, auth, fieldAnalysis, tests, scenario };
}

function main() {
  const { workspace, flags } = parseArgs(process.argv.slice(2));
  const r = validateWorkspace(workspace, { quiet: flags.has('quiet') });
  const s = r.summary;
  console.log(`工作区: ${r.workspace}`);
  console.log(`接口 ${s.endpoints} 个 | 模型 ${s.models} 个 | 鉴权方案 ${s.authSchemes} 个 | 有请求体的接口 ${s.requestBodyOperations} 个`);
  console.log(`请求体字段裁决: include ${s.includedFields} / exclude ${s.excludedFields}`);
  if (s.testCases || s.skipped) console.log(`单接口用例 ${s.testCases} 条 | 跳过说明 ${s.skipped} 条`);
  if (s.scenarioName) console.log(`多步场景「${s.scenarioName}」${s.scenarioSteps} 步`);
  if (r.errors.length) {
    console.log(`\n✗ 校验未通过：${r.errors.length} 个错误`);
  } else {
    console.log('\n✓ 校验通过' + (r.warnings.length ? `（有 ${r.warnings.length} 条警告，请查看上方）` : ''));
  }
  process.exit(r.errors.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
