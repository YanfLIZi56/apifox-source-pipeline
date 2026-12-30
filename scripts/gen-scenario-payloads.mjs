#!/usr/bin/env node
/**
 * Phase 6 渲染器：scenarios/design*.json → apifox test-scenario-update payload 文件。
 *
 * 渲染器不是决策器：步骤编排、断言、提取、用哪套鉴权全部由 design 决定；
 * 本脚本只做无判断转换（endpoint-id 查表、processor 结构化、传输方式渲染）。
 *
 * 传输方式（判断归 design，渲染归脚本）：
 *   - 默认：bindType="API" + syncMode="MANUAL" 绑定接口步骤（CLI 按接口定义展开参数）
 *   - step.transport = "customHttp"：临时请求步骤。适用于绑定步骤会自动补发接口定义全部
 *     query 参数且含方括号等 CLI 不编码字符的场景（如 RuoYi 的 params[beginXxx]，
 *     会被 Tomcat 拒绝）；query 由脚本直接并入 URL（CLI 对 parameters.query 的
 *     展开不可靠，见 references/pitfalls.md）。
 *
 * 逃生舱：
 *   - step.preScript / 场景 scripts 映射（同 gen-case-payloads）
 *   - step.raw = { preProcessors, postProcessors } 原样透传
 *   - 未知结构响亮失败并打印 offending 步骤
 *
 * 用法: node gen-scenario-payloads.mjs [.apifox-agent] [design 文件...] [--out <dir>]
 *   design 文件省略时默认 scenarios/design.json；可传多个（design-xxx.json）
 * 输出: <out>/<basename>.json（默认 <ws>/tmp/test-scenario-update/）
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, readJson } from './lib/common.mjs';
import { loudDie, resolveScript, buildAssertion, buildExtractor, buildCustomScript, paramArrays, buildRequestBody, passThroughRaw, mergeProcessors } from './lib/payloads.mjs';

const TRANSPORTS = new Set(['bound', 'customHttp']);

/** customHttp 的完整 URL：baseUrl + 路径参数替换（{{var}} 模板）+ query 并入（CLI 展开不可靠） */
function buildPlainUrl(baseUrl, urlPath, pathParams, query, where) {
  let p = urlPath;
  for (const [k, v] of Object.entries(pathParams || {})) p = p.replace(`{${k}}`, String(v));
  // 未替换占位符检查：忽略 {{var}} 运行期模板（先剥离再查单花括号）
  if (/\{[^}]+\}/.test(p.replace(/\{\{[^}]*\}\}/g, ''))) loudDie(`${where}: customHttp 路径仍含未替换的占位符 ${p}（请在 request.path 提供对应参数）`, p);
  let url = (baseUrl || '').replace(/\/+$/, '') + p;
  const qs = Object.entries(query || {}).map(([k, v]) => `${k}=${String(v)}`).join('&');
  if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  return url;
}

function main() {
  const { workspace: WS, opts, pos } = parseArgs(process.argv.slice(2));
  const config = readJson(path.join(WS, 'config.json'));
  const endpointMap = readJson(path.join(WS, 'spec/endpoint-map.json'));
  const PROJECT = config.apifox?.projectId;
  if (!PROJECT) loudDie('config.json 缺少 apifox.projectId');
  const BASE_URL = config.apifox?.baseUrl || config.openapi?.servers?.[0]?.url || '';

  const designFiles = pos.filter((p) => String(p).endsWith('.json') && !String(p).endsWith('config.json'));
  const files = designFiles.length ? designFiles.map((f) => path.resolve(WS, f)) : [path.join(WS, 'scenarios/design.json')];
  const outDir = path.resolve(opts.out || path.join(WS, 'tmp', 'test-scenario-update'));
  fs.mkdirSync(outDir, { recursive: true });

  for (const designFile of files) {
    if (!fs.existsSync(designFile)) loudDie(`找不到 design 文件 ${designFile}`);
    const design = readJson(designFile);
    if (!design.name || !Array.isArray(design.steps)) loudDie(`${designFile}: 缺少 name 或 steps`, { name: design.name });

    const steps = design.steps.map((st, idx) => {
      if (!st || typeof st !== 'object' || !st.id) loudDie(`${designFile}: 存在无 id 的步骤`, st);
      const where = `${designFile} 步骤 ${st.id}`;
      const apiDetailId = endpointMap[st.operation];
      if (!apiDetailId) loudDie(`${where}: endpoint-map 中找不到 ${st.operation}`, st.operation);
      const transport = st.transport || 'bound';
      if (!TRANSPORTS.has(transport)) loudDie(`${where}: 未知 transport "${transport}"（可用：${[...TRANSPORTS].join(' / ')}）`, st.transport);
      const method = st.operation.split(' ')[0].toLowerCase();
      const urlPath = st.operation.split(' ')[1];
      const raw = passThroughRaw(st.raw, where);

      const post = [];
      if (st.expect?.httpStatus !== undefined) post.push(buildAssertion({ subject: 'httpStatus', comparison: 'equal', value: st.expect.httpStatus, name: `HTTP 状态码 ${st.expect.httpStatus}` }, -1));
      (st.assertions || []).forEach((a, i) => post.push(buildAssertion(a, i)));
      (st.extract || []).forEach((e, i) => post.push(buildExtractor(e, i)));
      const pre = [];
      const script = resolveScript(design, st.preScript);
      if (script) pre.push(buildCustomScript(script, `s${idx + 1}.pre.0.customScript`));
      const preProcessors = mergeProcessors(pre, raw, 'preProcessors');
      const postProcessors = mergeProcessors(post, raw, 'postProcessors');

      if (transport === 'customHttp') {
        if (!BASE_URL) loudDie(`${where}: customHttp 需要 config.apifox.baseUrl（或 openapi.servers[0]）提供完整 URL 前缀`, null);
        const step = {
          id: st.id,
          number: idx + 1,
          name: st.name,
          type: 'customHttp',
          customHttpRequest: {
            id: 0,
            name: st.name,
            path: buildPlainUrl(BASE_URL, urlPath, st.request?.path, st.request?.query, where),
            method,
            folderId: 0,
            projectId: PROJECT,
            parameters: paramArrays(st.request, { skipQuery: true }),
            requestBody: buildRequestBody(st.request?.body),
            preProcessors,
            postProcessors,
            auth: {},
            advancedSettings: {},
            commonParameters: {},
          },
        };
        return step;
      }
      const hap = {
        type: 'DEBUG_CASE',
        name: st.name,
        apiDetailId,
        projectId: PROJECT,
        parameters: paramArrays(st.request),
        postProcessors,
      };
      if (st.request?.body !== undefined) hap.requestBody = buildRequestBody(st.request.body);
      if (preProcessors.length) hap.preProcessors = preProcessors;
      return { id: st.id, number: idx + 1, name: st.name, type: 'http', bindType: 'API', syncMode: 'MANUAL', httpApiCase: hap };
    });

    const payload = { name: design.name, description: design.description, priority: design.priority, steps };
    const base = path.basename(designFile, '.json').replace(/^design-?/, '') || 'main';
    const outFile = path.join(outDir, `scenario-${base}.json`);
    fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n');
    console.log(`${design.name} -> ${outFile}（${steps.length} 步）`);
  }
  console.log('后续步骤（判断与执行归 agent）：');
  console.log('  apifox cli-schema validate test-scenario-update --file <payload>');
  console.log(`  apifox test-scenario create --project ${PROJECT} [--branch <branch>] --name <name> --folder-id 0 --priority <n>   # 元数据`);
  console.log(`  apifox test-scenario update <scenarioId> --project ${PROJECT} [--branch <branch>] --file <payload>               # 步骤`);
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
