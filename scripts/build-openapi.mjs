#!/usr/bin/env node
/**
 * 把已验证的分析产物编译为 OpenAPI 3.0 规范：
 *   config.json + analysis/{inventory,auth-analysis,field-analysis}.json -> spec/openapi.json
 *
 * 通用编译器，不含任何项目硬编码：
 *   - 请求体：按接口使用 field-analysis 的内联 schema（只包含该接口需要的字段，带 required/nullable/description/constraints/example）
 *   - 鉴权：来自 auth-analysis；为受保护接口补 security、securitySchemes 与显式的凭证参数（便于 Apifox 场景步骤覆盖 Header/Cookie/Query）
 *   - 响应：endpoint.responses 优先；没有时回退到 config.openapi.responseEnvelope
 *
 * 用法: node <skill>/scripts/build-openapi.mjs [.apifox-agent]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, readJson, writeJson, printErrors, resolveFieldAnalysis } from './lib/common.mjs';
import { validateWorkspace } from './validate.mjs';

const CONSTRAINT_KEYS = ['minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'uniqueItems', 'default'];
const clone = (v) => JSON.parse(JSON.stringify(v));

function renderItems(it) {
  if (!it || typeof it !== 'object') return { type: 'string' };
  const s = {};
  if (it.type === 'file') { s.type = 'string'; s.format = 'binary'; }
  else { s.type = it.type || 'string'; if (it.format) s.format = it.format; }
  if (it.nullable) s.nullable = true;
  if (it.description) s.description = it.description;
  if (Array.isArray(it.enum)) s.enum = clone(it.enum);
  if (it.constraints && typeof it.constraints === 'object') for (const k of CONSTRAINT_KEYS) if (it.constraints[k] !== undefined) s[k] = clone(it.constraints[k]);
  if (it.example !== undefined) s.example = clone(it.example);
  if (it.type === 'array' && it.items) s.items = renderItems(it.items);
  if (it.type === 'object' && Array.isArray(it.fields)) Object.assign(s, renderObject(it.fields));
  return s;
}

function renderObject(fields) {
  const properties = {};
  const required = [];
  for (const f of fields || []) {
    if (!f || !f.name) continue;
    const s = {};
    if (f.type === 'file') { s.type = 'string'; s.format = 'binary'; }
    else { s.type = f.type || 'string'; if (f.format) s.format = f.format; }
    if (f.nullable) s.nullable = true;
    if (f.description) s.description = f.description;
    if (Array.isArray(f.enum)) s.enum = clone(f.enum);
    if (f.constraints && typeof f.constraints === 'object') for (const k of CONSTRAINT_KEYS) if (f.constraints[k] !== undefined) s[k] = clone(f.constraints[k]);
    if (f.example !== undefined) s.example = clone(f.example);
    if (f.type === 'array') s.items = renderItems(f.items || { type: 'string' });
    if (f.type === 'object' && Array.isArray(f.fields)) Object.assign(s, renderObject(f.fields));
    properties[f.name] = s;
    if (f.required) required.push(f.name);
  }
  const out = { type: 'object', properties };
  if (required.length) out.required = required;
  return out;
}

function guessExample(f) {
  if (f.example !== undefined) return clone(f.example);
  if (Array.isArray(f.enum) && f.enum.length) return clone(f.enum[0]);
  switch (f.type) {
    case 'string':
      if (f.format === 'date') return '2026-01-01';
      if (f.format === 'date-time') return '2026-01-01T00:00:00Z';
      if (f.format === 'email') return 'user@example.com';
      return 'string';
    case 'integer': case 'number': return 1;
    case 'boolean': return true;
    case 'file': return '(binary file)';
    case 'object': return Array.isArray(f.fields) ? buildExample(f.fields) : {};
    case 'array': {
      const it = f.items || { type: 'string' };
      if (it.example !== undefined) return [clone(it.example)];
      if (it.type === 'object' && Array.isArray(it.fields)) return [buildExample(it.fields)];
      if (it.type === 'array') return [];
      if (it.type === 'string') return ['string'];
      if (it.type === 'integer' || it.type === 'number') return [1];
      if (it.type === 'boolean') return [true];
      return [];
    }
    default: return null;
  }
}
function buildExample(fields) {
  const out = {};
  for (const f of fields || []) if (f && f.name) out[f.name] = guessExample(f);
  return out;
}

function authParamFor(scheme) {
  const cred = scheme?.guard?.credential;
  if (!cred) return null;
  const issueItems = [...(scheme.issue?.body || []), ...(scheme.issue?.cookies || []), ...(scheme.issue?.headers || [])];
  const varName = issueItems[0]?.variable || `${scheme.id}_token`;
  // schema 里 credential.valueTemplate 是显式写法；未提供时再按 prefix + 首个签发变量回退
  const valueTemplate = cred.valueTemplate || `${cred.prefix || ''}{{${varName}}}`;
  // 描述规范：只写消费者需要知道的使用格式；校验实现等证据留在 auth-analysis 工作区产物
  return {
    name: cred.name, in: cred.in, required: true,
    description: `鉴权凭证，格式：${valueTemplate}`,
    schema: { type: 'string', example: valueTemplate },
  };
}

export function buildOpenApi(workspaceDir) {
  const ws = path.resolve(workspaceDir);
  const v = validateWorkspace(ws, { quiet: true });
  if (v.errors.length) return { ok: false, errors: v.errors, warnings: v.warnings };
  const { config, inventory, auth, fieldAnalysis } = v;
  const envelope = config.openapi.responseEnvelope || {
    httpStatus: 200, contentType: 'application/json', description: '业务响应',
    schema: { type: 'object', properties: { code: { type: 'integer' }, message: { type: 'string' }, data: { nullable: true } }, required: ['code', 'message'] },
    successExample: { code: 0, message: 'success', data: null },
  };
  const defaultEnvelopeSchema = envelope.schema || { type: 'object', properties: { code: { type: 'integer' }, message: { type: 'string' }, data: { nullable: true } }, required: ['code', 'message'] };
  const schemes = new Map((auth.schemes || []).map((s) => [s.id, s]));
  const faMap = new Map((fieldAnalysis.operations || []).map((o) => [o.operation, o]));
  const faResolved = resolveFieldAnalysis(inventory, fieldAnalysis);

  const securitySchemes = {};
  for (const sc of auth.schemes || []) {
    const cred = sc.guard?.credential;
    if (!cred) continue;
    // 描述只保留方案名；校验实现细节属于工作区证据（auth-analysis.json），不进接口文档
    const desc = sc.name || sc.id;
    if (cred.in === 'header' && /^bearer\s*$/i.test(String(cred.prefix || ''))) securitySchemes[sc.id] = { type: 'http', scheme: 'bearer', description: desc };
    else securitySchemes[sc.id] = { type: 'apiKey', in: cred.in, name: cred.name, description: desc };
  }

  const tagNames = [...new Set((inventory.endpoints || []).map((e) => e.tag).filter(Boolean))];
  const tags = tagNames.map((name) => ({ name, ...(config.openapi.tagDescriptions?.[name] ? { description: config.openapi.tagDescriptions[name] } : {}) }));

  const paths = {};
  const usedOperationIds = new Set();
  const endpoints = [...(inventory.endpoints || [])].sort((a, b) => String(a.tag || '').localeCompare(String(b.tag || '')) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  for (const ep of endpoints) {
    // operationId 唯一化
    let opId = ep.operationId;
    if (!opId) opId = `${ep.method.toLowerCase()}${ep.path.replace(/\{[^}]+\}/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/_+$/g, '') || '_root'}`;
    let unique = opId, n = 2;
    while (usedOperationIds.has(unique)) unique = `${opId}_${n++}`;
    usedOperationIds.add(unique);

    const parameters = [];
    const seen = new Set();
    for (const p of ep.params || []) {
      const pk = `${p.in}:${p.name}`;
      if (seen.has(pk)) continue;
      seen.add(pk);
      const schema = { type: p.type === 'file' ? 'string' : (p.type || 'string') };
      if (p.type === 'file') schema.format = 'binary';
      if (p.nullable) schema.nullable = true;
      if (Array.isArray(p.enum)) schema.enum = clone(p.enum);
      if (p.constraints && typeof p.constraints === 'object') for (const k of CONSTRAINT_KEYS) if (p.constraints[k] !== undefined) schema[k] = clone(p.constraints[k]);
      const param = { name: p.name, in: p.in, required: p.in === 'path' ? true : !!p.required, schema };
      if (p.description) param.description = p.description;
      if (p.example !== undefined) param.example = clone(p.example);
      parameters.push(param);
    }
    const sc = ep.authSchemeId ? schemes.get(ep.authSchemeId) : null;
    if (sc) {
      const credParam = authParamFor(sc);
      if (credParam && !seen.has(`${credParam.in}:${credParam.name}`)) parameters.push(credParam);
    }

    const operation = {
      tags: ep.tag ? [ep.tag] : [],
      summary: ep.summary || `${ep.method} ${ep.path}`,
      // 描述规范：endpoint.description 只承载业务语义；sourceRefs 属于工作区证据，不导出到文档
      ...(ep.description ? { description: ep.description } : {}),
      operationId: unique,
      ...(parameters.length ? { parameters } : {}),
      ...(sc ? { security: [{ [ep.authSchemeId]: [] }] } : {}),
      ...(ep.deprecated ? { deprecated: true } : {}),
    };

    if (ep.requestBody) {
      const fa = faMap.get(ep.operationKey);
      const resolved = faResolved.ops.get(ep.operationKey);
      const contentType = fa?.contentType || ep.requestBody.contentType || 'application/json';
      const fields = resolved?.fields || [];
      const media = { schema: renderObject(fields), example: buildExample(fields) };
      if (fa?.description) media.description = fa.description;
      operation.requestBody = { required: ep.requestBody.required !== false, content: { [contentType]: media } };
    }

    const responses = {};
    if (Array.isArray(ep.responses) && ep.responses.length) {
      for (const r of ep.responses) {
        const status = String(r.status || '200');
        const contentType = r.contentType || (ep.streaming ? 'text/event-stream' : 'application/json');
        const schema = r.schema || (ep.streaming ? { type: 'string' } : defaultEnvelopeSchema);
        const media = { schema };
        if (r.example !== undefined) media.example = clone(r.example);
        responses[status] = { description: r.description || (status === '200' ? '成功' : `HTTP ${status}`), content: { [contentType]: media } };
      }
    } else {
      const status = String(envelope.httpStatus ?? 200);
      const contentType = ep.streaming ? 'text/event-stream' : (envelope.contentType || 'application/json');
      const schema = ep.streaming ? { type: 'string' } : defaultEnvelopeSchema;
      const example = envelope.successExample !== undefined ? envelope.successExample : { code: 0, message: 'success', data: null };
      responses[status] = {
        description: envelope.description || (ep.streaming ? '流式响应（text/event-stream）' : '响应'),
        content: { [contentType]: { schema, ...(ep.streaming ? {} : { example }) } },
      };
    }
    operation.responses = responses;

    paths[ep.path] = paths[ep.path] || {};
    paths[ep.path][ep.method.toLowerCase()] = operation;
  }

  const spec = {
    openapi: '3.0.3',
    info: { title: config.openapi.title, version: config.openapi.version, ...(config.openapi.description ? { description: config.openapi.description } : {}) },
    ...(config.openapi.servers?.length ? { servers: config.openapi.servers } : {}),
    ...(tags.length ? { tags } : {}),
    paths,
    components: {
      ...(Object.keys(securitySchemes).length ? { securitySchemes } : {}),
    },
  };
  if (!Object.keys(spec.components).length) delete spec.components;
  return { ok: true, spec, warnings: v.warnings, stats: { paths: Object.keys(paths).length, operations: endpoints.length, securitySchemes: Object.keys(securitySchemes).length } };
}

function main() {
  const { workspace } = parseArgs(process.argv.slice(2));
  const r = buildOpenApi(workspace);
  if (!r.ok) {
    printErrors('无法生成 OpenAPI：产物校验未通过', r.errors, r.warnings);
    process.exit(1);
  }
  const outFile = path.join(path.resolve(workspace), 'spec', 'openapi.json');
  writeJson(outFile, r.spec);
  console.log(`OpenAPI 已生成: ${outFile}`);
  console.log(`paths ${r.stats.paths} 个 | operations ${r.stats.operations} 个 | securitySchemes ${r.stats.securitySchemes} 个`);
  if (r.warnings.length) console.log(`校验警告 ${r.warnings.length} 条（运行 validate.mjs 查看详情）`);
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
