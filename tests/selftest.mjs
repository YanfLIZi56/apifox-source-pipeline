#!/usr/bin/env node
/**
 * Skill 自带脚本的自测（不访问网络、不调用 Apifox 云端）：
 *   - validate 通过 fixture 工作区
 *   - validate 能发现"字段漏裁决"
 *   - build-openapi 生成的请求体只包含分析后保留的字段/必填/nullable/嵌套对象/鉴权
 *   - openapi-diff 能识别新增必填参数、删除接口等 breaking 变化
 *   - sync-apifox --plan-only 在首次同步时只输出计划、不写状态文件
 * 用法: node tests/selftest.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { spawnSync } from 'node:child_process';
import { diffOpenApi } from '../scripts/openapi-diff.mjs';
import { loadSchemas } from '../scripts/lib/common.mjs';
import { DRIFT_FIELDS, canonicalOperation, hashStable, normalizeOperationKey } from '../scripts/lib/drift.mjs';
import { validateSchema } from '../scripts/lib/schema.mjs';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, '..');
const scripts = path.join(skillRoot, 'scripts');
const fixture = path.join(__dirname, 'fixtures', 'sample');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apifox-source-pipeline-selftest-'));
let failed = 0;
function check(cond, msg) { if (cond) console.log('  ✓ ' + msg); else { failed++; console.log('  ✗ ' + msg); } }
function run(script, args = [], env = {}) {
  const r = spawnSync(process.execPath, [path.join(scripts, script), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
function readJsonFile(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeJsonFile(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8'); }
function copySample(name) {
  const dst = path.join(tmp, name);
  fs.cpSync(fixture, dst, { recursive: true });
  return path.join(dst, '.apifox-agent');
}
function makeMockCli(dir, mockScript) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'apifox.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, 'apifox');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
  fs.chmodSync(sh, 0o755);
  return sh;
}

try {
  /* ---------- 1. validate ---------- */
  console.log('\n[1] validate fixture');
  const ws = copySample('ok');
  let r = run('validate.mjs', [ws]);
  check(r.status === 0, 'validate 退出码 0');
  check(r.out.includes('校验通过'), '输出"校验通过"');
  check(r.out.includes('请求体字段裁决: include 11 / exclude 7'), '字段裁决计数正确（include 11 / exclude 7）');

  /* ---------- 2. build-openapi ---------- */
  console.log('\n[2] build-openapi');
  r = run('build-openapi.mjs', [ws]);
  check(r.status === 0, 'build-openapi 退出码 0');
  const spec = JSON.parse(fs.readFileSync(path.join(ws, 'spec', 'openapi.json'), 'utf8'));
  check(Object.keys(spec.paths).length === 4, 'paths = 4');
  const reg = spec.paths['/auth/register'].post;
  const regSchema = reg.requestBody.content['application/json'].schema;
  check(JSON.stringify(Object.keys(regSchema.properties)) === JSON.stringify(['phone', 'password', 'nickname', 'captcha']), '注册请求体只含 4 个需要的字段（排除 inviteCode/createTime/deleted）');
  check(JSON.stringify(regSchema.required) === JSON.stringify(['phone', 'password', 'captcha']), '注册请求体 required = phone,password,captcha');
  check(regSchema.properties.nickname.nullable === true && regSchema.properties.phone.nullable === undefined, 'nullable 正确（nickname 可空，phone 不可空）');
  check(regSchema.properties.phone.pattern === '^1[3-9]\\d{9}$', 'constraints.pattern 写入 schema');
  check(reg.parameters === undefined, '公开接口（注册）不注入鉴权参数');
  const order = spec.paths['/orders'].post;
  const orderSchema = order.requestBody.content['application/json'].schema;
  check(JSON.stringify(Object.keys(orderSchema.properties)) === JSON.stringify(['productId', 'quantity', 'address', 'remark']), '下单请求体排除 createTime/updateTime');
  const addr = orderSchema.properties.address;
  check(JSON.stringify(Object.keys(addr.properties)) === JSON.stringify(['province', 'city', 'detail']), '嵌套对象 AddressDto 裁剪为 3 个字段');
  check(JSON.stringify(addr.required) === JSON.stringify(['province', 'city', 'detail']), '嵌套对象 required 正确');
  check(order.security && order.security[0]['shop-jwt'], '受保护接口带 security');
  check(spec.components.securitySchemes['shop-jwt']?.scheme === 'bearer', 'securitySchemes 生成 http bearer');
  const authParam = (order.parameters || []).find((p) => p.name === 'Authorization' && p.in === 'header');
  check(!!authParam && authParam.required === true, '受保护接口补 Authorization header 参数（便于场景覆盖）');
  check(spec.paths['/orders/stream'].get.responses['200'].content['text/event-stream'] !== undefined, 'SSE 接口响应是 text/event-stream');

  /* ---------- 3. openapi-diff ---------- */
  console.log('\n[3] openapi-diff');
  const oldFile = path.join(ws, 'spec', 'openapi.json');
  const newFile = path.join(tmp, 'openapi-next.json');
  const next = JSON.parse(JSON.stringify(spec));
  delete next.paths['/orders/stream'];
  next.paths['/orders'].post.parameters.push({ name: 'tenantId', in: 'query', required: true, schema: { type: 'string' } });
  next.paths['/orders'].post.summary = '创建订单（新）';
  fs.writeFileSync(newFile, JSON.stringify(next, null, 2));
  r = run('openapi-diff.mjs', [oldFile, newFile, '--json']);
  check(r.status === 0, 'openapi-diff 退出码 0');
  let diff = null; try { diff = JSON.parse(r.out); } catch {}
  check(!!diff && diff.hasBreaking === true, '识别到破坏性变更');
  check(!!diff && diff.removed.some((x) => x.key === 'GET /orders/stream'), '识别删除接口 GET /orders/stream');
  const mod = diff?.modified.find((x) => x.key === 'POST /orders');
  check(!!mod && mod.breaking === true && mod.changes.some((c) => c.text.includes('tenantId') && c.severity === 'breaking'), '识别新增必填 query 参数 tenantId');
  check(!!mod && mod.changes.some((c) => c.area === '摘要' && c.severity === 'compatible'), '摘要变化归为 compatible');

  /* ---------- 4. sync --plan-only（首次） ---------- */
  console.log('\n[4] sync-apifox --plan-only（首次，不写状态、不访问云端）');
  r = run('sync-apifox.mjs', [ws, '--plan-only']);
  check(r.status === 0, 'sync --plan-only 退出码 0');
  check(r.out.includes('首次同步') && r.out.includes('--plan-only'), '输出首次同步计划且说明未写入');
  check(!fs.existsSync(path.join(ws, 'sync', 'sync-state.json')), '没有生成 sync/sync-state.json');

  /* ---------- 4b. 非首次 sync --plan-only（离线 mock）：无变化 & 有变化 & 项目不匹配护栏 ---------- */
  console.log('\n[4b] sync-apifox --plan-only（已有状态，离线 mock）');
  const mockScript = path.join(__dirname, 'mock-apifox.mjs');
  const mockCli = makeMockCli(path.join(tmp, 'mock cli'), mockScript);
  const statefulMockState = path.join(tmp, 'mock-stateful-state.json');
  const statefulEnv = { APIFOX_CLI: mockCli, MOCK_APIFOX_STATE: statefulMockState };
  const ws2 = copySample('stateful');
  let r2 = run('build-openapi.mjs', [ws2]);
  check(r2.status === 0 && fs.existsSync(path.join(ws2, 'spec', 'openapi.json')), '非首次测试准备：已生成 spec/openapi.json');
  fs.mkdirSync(path.join(ws2, 'sync'), { recursive: true });
  fs.copyFileSync(path.join(ws2, 'spec', 'openapi.json'), path.join(ws2, 'sync', 'baseline.openapi.json'));
  fs.writeFileSync(path.join(ws2, 'sync', 'sync-state.json'), JSON.stringify({
    version: 1, projectId: '12345', branch: null, sourceRoot: '.',
    firstSync: { at: '2026-01-01T00:00:00Z', commit: null, commitShort: null, subject: null },
    lastSync: { at: '2026-01-01T00:00:00Z', commit: null, commitShort: null, subject: null },
    lastSyncCommit: null, baselineOpenapi: 'sync/baseline.openapi.json', history: []
  }, null, 2));
  r2 = run('sync-apifox.mjs', [ws2, '--plan-only'], statefulEnv);
  check(r2.status === 0 && r2.out.includes('接口变化：新增 0 / 修改 0 / 删除 0'), '无变化的非首次 plan-only 输出 0 变化');
  check(fs.existsSync(path.join(ws2, 'sync', 'change-plan.md')), '生成 sync/change-plan.md');
  // 改一处 spec 触发 diff（只改候选文件，不动 baseline）
  const nextSpec = JSON.parse(fs.readFileSync(path.join(ws2, 'spec', 'openapi.json'), 'utf8'));
  nextSpec.paths['/orders'].post.parameters.push({ name: 'tenantId', in: 'query', required: true, schema: { type: 'string' } });
  fs.writeFileSync(path.join(ws2, 'spec', 'openapi.json'), JSON.stringify(nextSpec, null, 2));
  r2 = run('sync-apifox.mjs', [ws2, '--plan-only'], statefulEnv);
  check(r2.status === 0 && r2.out.includes('接口变化：新增 0 / 修改 1 / 删除 0') && r2.out.includes('破坏性 1'), '有变更时 plan-only 输出修改 1/破坏性 1（不写入、不推进状态）');
  check(r2.out.includes('drift：无快照基线') || r2.out.includes('drift 审计失败'), '有变更时 plan-only 做 drift 审计（mock：无快照基线）');
  check(fs.readFileSync(path.join(ws2, 'sync', 'change-plan.md'), 'utf8').includes('tenantId'), 'change-plan.md 列出 tenantId');
  const stateAfter = JSON.parse(fs.readFileSync(path.join(ws2, 'sync', 'sync-state.json'), 'utf8'));
  check(!stateAfter.lastSyncCommit, 'plan-only 不改 state（lastSyncCommit 仍为空）');
  // 项目 ID 与状态不一致的护栏
  const cfgFile = path.join(ws2, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); cfg.apifox.projectId = 99999; fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  r2 = run('sync-apifox.mjs', [ws2, '--plan-only'], statefulEnv);
  check(r2.status === 1 && r2.out.includes('不一致'), 'sync-state 与 config 的 projectId 不一致时拒绝执行');

  /* ---------- 5. validate 负例：漏裁决 ---------- */
  console.log('\n[5] validate 负例：字段漏裁决');
  const badWs = copySample('bad');
  const faFile = path.join(badWs, 'analysis', 'field-analysis.json');
  const fa = JSON.parse(fs.readFileSync(faFile, 'utf8'));
  const op = fa.operations.find((o) => o.operation === 'POST /orders');
  op.fields = op.fields.filter((f) => f.name !== 'remark');
  fs.writeFileSync(faFile, JSON.stringify(fa, null, 2));
  r = run('validate.mjs', [badWs]);
  check(r.status === 1, 'validate 退出码 1');
  check(r.out.includes('remark 没有被裁决'), '错误信息指出 remark 没有被裁决');

  /* ---------- 6. openapi-diff 递归 / 请求体必填 / 响应新增字段 ---------- */
  console.log('\n[6] openapi-diff 递归 schema 与 requestBody.required');
  const nestedNew = JSON.parse(JSON.stringify(spec));
  delete nestedNew.paths['/orders'].post.requestBody.content['application/json'].schema.properties.address.properties.detail;
  nestedNew.paths['/orders'].post.requestBody.content['application/json'].schema.properties.address.required = ['province', 'city'];
  const nd = diffOpenApi(spec, nestedNew);
  const nestedMod = nd.modified.find((x) => x.key === 'POST /orders');
  check(!!nestedMod && nestedMod.breaking === true, '嵌套对象删除必填字段判为 breaking');
  check(!!nestedMod && nestedMod.changes.some((c) => c.severity === 'breaking' && c.text.includes('address.properties.detail') === false && c.text.includes('address.detail')), 'diff 文本定位到 address.detail');
  const bodyOptional = JSON.parse(JSON.stringify(spec));
  bodyOptional.paths['/orders'].post.requestBody.required = false;
  const dOpt = diffOpenApi(spec, bodyOptional);
  check(dOpt.modified.find((x) => x.key === 'POST /orders')?.breaking === false && dOpt.modified[0].changes.some((c) => c.text.includes('请求体从必填变为可选')), 'requestBody required true→false 判为 compatible');
  const dReq = diffOpenApi(bodyOptional, spec);
  check(dReq.modified.find((x) => x.key === 'POST /orders')?.breaking === true, 'requestBody required false→true 判为 breaking');
  const respAdd = JSON.parse(JSON.stringify(spec));
  respAdd.paths['/orders'].post.responses['200'].content['application/json'].schema.properties.extra = { type: 'string' };
  const dResp = diffOpenApi(spec, respAdd);
  const respMod = dResp.modified.find((x) => x.key === 'POST /orders');
  check(!!respMod && respMod.breaking === false && respMod.changes.some((c) => c.text.includes('响应新增字段 extra') && c.severity === 'compatible'), '响应新增可选字段判为 compatible');

  /* ---------- 7. validate 边界 ---------- */
  console.log('\n[7] validate 边界：request 不可用自身 extract / sourceRefs / 全 excluded 对象 / 场景 scheme 不一致');
  const badExtractWs = copySample('bad-extract');
  const extractTestsFile = path.join(badExtractWs, 'tests', 'design.json');
  const extractTests = readJsonFile(extractTestsFile);
  extractTests.testCases.find((c) => c.id === 'register-ok').request.body.note = '{{token}}';
  writeJsonFile(extractTestsFile, extractTests);
  r = run('validate.mjs', [badExtractWs]);
  check(r.status === 1 && r.out.includes('token') && r.out.includes('request'), 'request 引用本用例 extract 变量被拒绝');

  const noSourceRefsWs = copySample('bad-source-refs');
  const noSrcInvFile = path.join(noSourceRefsWs, 'analysis', 'inventory.json');
  const noSrcInv = readJsonFile(noSrcInvFile);
  delete noSrcInv.endpoints[0].sourceRefs;
  writeJsonFile(noSrcInvFile, noSrcInv);
  r = run('validate.mjs', [noSourceRefsWs]);
  check(r.status === 1 && r.out.includes('sourceRefs'), 'endpoint 缺少 sourceRefs 被拒绝');

  const allExcludedWs = copySample('all-excluded');
  const allExInvFile = path.join(allExcludedWs, 'analysis', 'inventory.json');
  const allExInv = readJsonFile(allExInvFile);
  allExInv.models.EmptyNested = { fields: [{ name: 'secret', type: 'string', nullable: false }] };
  allExInv.models.OrderCreateDto.fields.push({ name: 'meta', type: 'object', model: 'EmptyNested', nullable: true });
  writeJsonFile(allExInvFile, allExInv);
  const allExFaFile = path.join(allExcludedWs, 'analysis', 'field-analysis.json');
  const allExFa = readJsonFile(allExFaFile);
  allExFa.operations.find((o) => o.operation === 'POST /orders').fields.push({
    name: 'meta', type: 'object', model: 'EmptyNested', required: false, nullable: true, description: '元数据', evidence: ['OrderCreateDto.java:12'],
    fields: [], excluded: [{ name: 'secret', reason: '内部字段', category: 'internal', evidence: ['EmptyNested.java:3'] }],
  });
  writeJsonFile(allExFaFile, allExFa);
  r = run('validate.mjs', [allExcludedWs]);
  check(r.status === 0, '对象字段所有子字段都 excluded 时校验通过');

  const badSchemeWs = copySample('bad-scenario-scheme');
  const badSchemeAuthFile = path.join(badSchemeWs, 'analysis', 'auth-analysis.json');
  const badSchemeAuth = readJsonFile(badSchemeAuthFile);
  badSchemeAuth.schemes.push({
    id: 'alt-scheme', name: '备用鉴权', issuedBy: ['POST /auth/register'],
    issue: { body: [{ path: '$.data.access_token', variable: 'alt_token', scope: 'globals' }], cookies: [], headers: [] },
    guard: { impl: 'AltGuard', protects: ['/orders/**'], credential: { in: 'header', name: 'X-Alt', prefix: '' } },
    confidence: 'high', evidence: ['AltGuard.java:1'],
  });
  writeJsonFile(badSchemeAuthFile, badSchemeAuth);
  const badSchemeScenFile = path.join(badSchemeWs, 'scenarios', 'design.json');
  const badSchemeScen = readJsonFile(badSchemeScenFile);
  const createStep = badSchemeScen.steps.find((s) => s.id === 'create-order');
  createStep.auth = { scheme: 'alt-scheme' };
  createStep.request.headers = { 'X-Alt': '{{shop_token}}' };
  writeJsonFile(badSchemeScenFile, badSchemeScen);
  r = run('validate.mjs', [badSchemeWs]);
  check(r.status === 1 && r.out.includes('auth.scheme=alt-scheme') && r.out.includes('不一致'), '场景 auth.scheme 与 inventory.authSchemeId 不一致被拒绝');

  /* ---------- 8. sync-apifox 真实路径（mock CLI，带空格路径 + Windows .cmd） ---------- */
  console.log('\n[8] sync-apifox 首次/增量/环境同步（mock CLI）');
  const firstWs = copySample('sync-first 中文');
  const firstCfgFile = path.join(firstWs, 'config.json');
  const firstCfg = readJsonFile(firstCfgFile);
  firstCfg.apifox.environmentId = 7001;
  writeJsonFile(firstCfgFile, firstCfg);
  r = run('build-openapi.mjs', [firstWs]);
  check(r.status === 0, 'mock 首次同步准备：build-openapi 成功');
  const firstMockState = path.join(tmp, 'mock-first-state.json');
  const mockEnv = { APIFOX_CLI: mockCli, MOCK_APIFOX_STATE: firstMockState };
  r = run('sync-apifox.mjs', [firstWs, '--yes'], mockEnv);
  check(r.status === 0, '首次 sync --yes 退出码 0（含 .cmd / 带空格路径）');
  check(r.out.includes('首次同步完成'), '首次 sync 输出首次同步完成');
  check(r.out.includes('目标核对') && r.out.includes('Mock Project') && r.out.includes('云端接口数'), '首次同步确认摘要含四值（项目名/分支/云端接口数/快照接口数）');
  const syncState1 = readJsonFile(path.join(firstWs, 'sync', 'sync-state.json'));
  check(!!syncState1.firstSync?.at && syncState1.lastSyncCommit === null, '首次同步写入 firstSync，非 Git 仓库 lastSyncCommit=null');
  const map1 = readJsonFile(path.join(firstWs, 'spec', 'endpoint-map.json'));
  check(Object.keys(map1).length === 4, '首次同步 endpoint-map = 4 个接口');
  const mock1 = readJsonFile(firstMockState);
  check(Object.keys(mock1.endpoints).length === 4, 'mock 云端收到 4 个接口');
  check(mock1.environment?.envId === '7001'
    && mock1.environment.payload.baseUrls?.default === 'http://127.0.0.1:8080'
    && mock1.environment.payload.baseUrls?.['777'] === 'http://127.0.0.1:8080', '首次同步写入环境 baseUrls（含模块 server id 777）');
  check(mock1.calls.some((c) => c[0] === 'endpoint' && c[1] === 'list') && !mock1.calls.some((c) => c.includes('--page-size')), 'endpoint list 未传 --page-size（避免只取第一页）');

  const firstSpecFile = path.join(firstWs, 'spec', 'openapi.json');
  const specNext = readJsonFile(firstSpecFile);
  delete specNext.paths['/orders/stream'];
  specNext.paths['/orders'].post.summary = '创建订单 v2';
  specNext.paths['/orders/count'] = {
    get: {
      tags: ['Orders'], summary: '统计订单', operationId: 'countOrders',
      responses: { 200: { description: '成功', content: { 'application/json': { schema: { type: 'object', properties: { code: { type: 'integer' }, message: { type: 'string' }, data: { type: 'integer' } }, required: ['code', 'message'] } } } } },
    },
  };
  writeJsonFile(firstSpecFile, specNext);
  const removedId = map1['GET /orders/stream'];
  r = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes', '--confirm-delete=GET /orders/stream'], mockEnv);
  check(r.status === 0, '增量 sync --assume-changed --yes 退出码 0');
  check(r.out.includes('增量同步完成') && r.out.includes('新增 1 / 修改 1 / 删除 1'), '增量 sync 报告 新增 1 / 修改 1 / 删除 1');
  const mock2 = readJsonFile(firstMockState);
  const keys2 = Object.keys(mock2.endpoints).sort();
  check(keys2.length === 4 && !keys2.includes('GET /orders/stream') && keys2.includes('GET /orders/count'), '增量后云端接口集合正确（删旧增新）');
  const map2 = readJsonFile(path.join(firstWs, 'spec', 'endpoint-map.json'));
  check(!map2['GET /orders/stream'] && !!map2['GET /orders/count'] && Object.keys(map2).length === 4, '增量后 endpoint-map 刷新');
  const lastImport = mock2.imports[mock2.imports.length - 1];
  check(lastImport?.file === 'openapi-delta.json'
    && lastImport.keys.includes('POST /orders') && lastImport.keys.includes('GET /orders/count')
    && !lastImport.keys.includes('GET /orders/{id}') && !lastImport.keys.includes('POST /auth/register'), '增量只导入 added+modified 的 delta 接口');
  check(mock2.calls.some((c) => c[0] === 'endpoint' && c[1] === 'delete' && c[2] === String(removedId)), '被删接口按 endpointId 调用 endpoint delete');
  const syncState2 = readJsonFile(path.join(firstWs, 'sync', 'sync-state.json'));
  check(syncState2.history.length === 2 && syncState2.history[1].mode === 'incremental' && !!syncState2.lastSync?.at, '增量后 sync-state 历史/时间更新');
  const baseline2 = readJsonFile(path.join(firstWs, 'sync', 'baseline.openapi.json'));
  check(!baseline2.paths['/orders/stream'] && !!baseline2.paths['/orders/count'], '增量后基线更新为新 spec');
  // serverId fixup：首次导入后自动绑定；已绑定后跳过
  check(mock1.calls.some((c) => c[0] === 'endpoint' && c[1] === 'get'), '首次同步探测 endpoint serverId（一次 get 零成本探测）');
  check(Object.values(mock1.endpoints).every((e) => e.serverId === 'default'), '首次同步自动绑定 endpoint 服务 default（修复运行时 http:///path）');
  check(mock2.endpoints['GET /orders/count'].serverId === 'default', '只为增量写集中新接口绑定服务');

  console.log('\n[9] sync-apifox 损坏状态保护');
  const corruptWs = copySample('sync-corrupt');
  r = run('build-openapi.mjs', [corruptWs]);
  check(r.status === 0, '损坏状态测试准备：build-openapi 成功');
  fs.mkdirSync(path.join(corruptWs, 'sync'), { recursive: true });
  const corruptStateFile = path.join(corruptWs, 'sync', 'sync-state.json');
  fs.writeFileSync(corruptStateFile, '{not valid json', 'utf8');
  const corruptMockState = path.join(tmp, 'mock-corrupt-state.json');
  r = run('sync-apifox.mjs', [corruptWs, '--plan-only'], { APIFOX_CLI: mockCli, MOCK_APIFOX_STATE: corruptMockState });
  check(r.status === 1 && r.out.includes('同步状态文件损坏'), '损坏的 sync-state.json 直接报错而不是当作首次同步');
  check(fs.readFileSync(corruptStateFile, 'utf8') === '{not valid json', '损坏状态文件未被覆盖');
  check(!fs.existsSync(corruptMockState), '状态损坏时未调用 Apifox CLI');

  /* ---------- 10. 差分格式：exclusionDefaults + 字段继承 ---------- */
  console.log('\n[10] 差分格式（exclusionDefaults + 字段继承）');
  const diffWs = copySample('diff-format');
  r = run('build-openapi.mjs', [diffWs]);
  check(r.status === 0, '差分测试准备：绝对式 build 成功');
  const absSpecText = fs.readFileSync(path.join(diffWs, 'spec', 'openapi.json'), 'utf8');
  const diffFaFile = path.join(diffWs, 'analysis', 'field-analysis.json');
  const diffFa = readJsonFile(diffFaFile);
  diffFa.exclusionDefaults = {
    _global: [
      { name: 'createTime', reason: '服务端统一填充，非客户端输入', category: 'server-managed', evidence: ['AuthServiceImpl.register:58'] },
      { name: 'updateTime', reason: '服务端统一填充，非客户端输入', category: 'server-managed', evidence: ['OrderServiceImpl.create:48'] }
    ],
    RegisterRequest: [
      { name: 'inviteCode', reason: '注册接口当前不读取邀请码', category: 'not-used-in-operation', evidence: ['AuthServiceImpl.register:41'] },
      { name: 'deleted', reason: '内部软删标记，由服务端维护', category: 'internal', evidence: ['RegisterRequest.java:22'] }
    ],
    AddressDto: [
      { name: 'internalCode', reason: '内部编码，接口不接收', category: 'internal', evidence: ['AddressDto.java:12'] }
    ]
  };
  const stripField = (f) => {
    const out = { name: f.name, required: f.required };
    if (f.description) out.description = f.description;
    if (f.example !== undefined) out.example = f.example;
    if (f.constraints) out.constraints = f.constraints;
    if (f.model) out.model = f.model;
    if (Array.isArray(f.fields)) out.fields = f.fields.map(stripField);
    if (Array.isArray(f.excluded)) out.excluded = []; // 全部由默认排除接管
    return out;
  };
  for (const op of diffFa.operations) {
    if (!op.model) continue;
    op.fields = op.fields.map(stripField);
    op.excluded = []; // 全部由默认排除接管
  }
  writeJsonFile(diffFaFile, diffFa);
  r = run('validate.mjs', [diffWs]);
  check(r.status === 0, '差分格式校验通过（样板排除全走 exclusionDefaults）');
  r = run('build-openapi.mjs', [diffWs]);
  check(r.status === 0, '差分格式 build 退出码 0');
  const diffSpecText = fs.readFileSync(path.join(diffWs, 'spec', 'openapi.json'), 'utf8');
  check(diffSpecText === absSpecText, '差分与绝对式编译产物逐字节一致（type/nullable 继承无损）');
  // 逃生舱：默认排除的字段被本操作 include（include 优先于默认排除）
  const escFa = readJsonFile(diffFaFile);
  escFa.operations.find((o) => o.operation === 'POST /orders').fields.push({ name: 'updateTime', required: false, description: '例外：本操作允许指定更新时间', example: '2026-01-01T00:00:00Z' });
  writeJsonFile(diffFaFile, escFa);
  r = run('validate.mjs', [diffWs]);
  check(r.status === 0, '逃生舱：默认排除的字段写进 fields 即 include，不报冲突');
  r = run('build-openapi.mjs', [diffWs]);
  const escSpec = readJsonFile(path.join(diffWs, 'spec', 'openapi.json'));
  check(escSpec.paths['/orders'].post.requestBody.content['application/json'].schema.properties.updateTime !== undefined, '逃生舱字段进入编译产物');
  // 负例：差分格式下漏裁决仍被抓（不在 fields/excluded/defaults 任何一处）
  const diffBadWs = copySample('diff-bad');
  let rdb = run('build-openapi.mjs', [diffBadWs]);
  const dbFaFile = path.join(diffBadWs, 'analysis', 'field-analysis.json');
  const dbFa = readJsonFile(dbFaFile);
  dbFa.exclusionDefaults = { _global: [{ name: 'createTime', reason: '服务端统一填充', category: 'server-managed', evidence: ['AuthServiceImpl.register:58'] }] };
  const dbOrders = dbFa.operations.find((o) => o.operation === 'POST /orders');
  dbOrders.fields = dbOrders.fields.filter((f) => f.name !== 'remark'); // remark 不在任何排除声明里
  dbOrders.excluded = dbOrders.excluded.filter((e) => e.name !== 'updateTime'); // updateTime 也脱离裁决
  writeJsonFile(dbFaFile, dbFa);
  rdb = run('validate.mjs', [diffBadWs]);
  check(rdb.status === 1, '差分格式漏裁决退出码 1');
  check(rdb.out.includes('remark 没有被裁决') && rdb.out.includes('必须出现在 fields / excluded / exclusionDefaults'), '错误信息指出 remark/updateTime 未被裁决并提示三个通道');

  /* ---------- 11. 渲染器 gen-case-payloads / gen-scenario-payloads ---------- */
  console.log('\n[11] 渲染器（design → payload，判断归 design、渲染归脚本）');
  const genWs = copySample('gen');
  writeJsonFile(path.join(genWs, 'spec', 'endpoint-map.json'), {
    'POST /auth/register': 2001, 'POST /orders': 2002, 'GET /orders/{id}': 2003, 'GET /orders/stream': 2004,
  });
  const genTestsFile = path.join(genWs, 'tests', 'design.json');
  const genTests = readJsonFile(genTestsFile);
  genTests.scripts = { 'login-shop': "pm.variables.set('shop_token', 'fixture-token');" };
  genTests.testCases.find((c) => c.id === 'create-order-ok').preScript = 'login-shop';
  genTests.testCases.find((c) => c.id === 'register-ok').raw = { postProcessors: [{ id: 'raw.delay.0', type: 'delay', data: 100, defaultEnable: true, enable: true }] };
  writeJsonFile(genTestsFile, genTests);
  const caseOut = path.join(tmp, 'gen-cases');
  r = run('gen-case-payloads.mjs', [genWs, '--out', caseOut]);
  check(r.status === 0 && r.out.includes('已生成 3 个'), 'gen-case-payloads 生成 3 个 payload');
  const regPayload = readJsonFile(path.join(caseOut, 'register-ok.json'));
  check(regPayload.categoryId === 11 && regPayload.apiDetailId === 2001, 'categoryId/apiDetailId 查表（positive→11、register→2001）');
  check(regPayload.method === 'post' && regPayload.path === '/auth/register', 'method 小写 + path 快照');
  check(regPayload.postProcessors[0].type === 'assertion' && regPayload.postProcessors[0].data.subject === 'httpCode' && regPayload.postProcessors[0].data.value === '200', 'expect.httpStatus → 首位 httpCode 断言');
  const regExtract = regPayload.postProcessors.find((p) => p.type === 'extractor');
  check(!!regExtract && regExtract.data.variableName === 'token' && regExtract.data.variableType === 'local', 'extract → extractor（local 作用域）');
  check(regPayload.postProcessors.some((p) => p.type === 'delay' && p.data === 100), 'raw 透传 processor 原样附加');
  const okPayload = readJsonFile(path.join(caseOut, 'create-order-ok.json'));
  check(okPayload.preProcessors[0].type === 'customScript' && okPayload.preProcessors[0].data.includes('shop_token'), 'preScript 经 scripts 映射渲染为前置脚本');
  const secPayload = readJsonFile(path.join(caseOut, 'create-order-no-auth.json'));
  check(secPayload.categoryId === 14, 'security → categoryId 14');
  // 响亮失败：分类映射缺失 / 接口不在 endpoint-map
  const noCatDir = path.join(tmp, 'gen-nocat');
  fs.cpSync(genWs, noCatDir, { recursive: true });
  const noCatCfg = readJsonFile(path.join(noCatDir, 'config.json'));
  delete noCatCfg.apifox.categories;
  writeJsonFile(path.join(noCatDir, 'config.json'), noCatCfg);
  r = run('gen-case-payloads.mjs', [noCatDir, '--out', path.join(tmp, 'gen-nocat-out')]);
  check(r.status === 1 && r.out.includes('categories'), '缺分类映射时响亮失败并提示获取分类 ID');
  const noMapDir = path.join(tmp, 'gen-nomap');
  fs.cpSync(genWs, noMapDir, { recursive: true });
  const noMapTests = readJsonFile(path.join(noMapDir, 'tests', 'design.json'));
  noMapTests.testCases[0].operation = 'POST /nope';
  writeJsonFile(path.join(noMapDir, 'tests', 'design.json'), noMapTests);
  r = run('gen-case-payloads.mjs', [noMapDir, '--out', path.join(tmp, 'gen-nomap-out')]);
  check(r.status === 1 && r.out.includes('endpoint-map'), '接口不在 endpoint-map 时响亮失败');

  const scenOut = path.join(tmp, 'gen-scenarios');
  r = run('gen-scenario-payloads.mjs', [genWs, 'scenarios/design.json', '--out', scenOut]);
  check(r.status === 0, 'gen-scenario-payloads 退出码 0');
  const scenPayload = readJsonFile(path.join(scenOut, 'scenario-main.json'));
  check(scenPayload.name === '注册 → 下单 → 查单（动态凭证）' && scenPayload.steps.length === 3, '场景名与 3 步');
  const s2 = scenPayload.steps[1];
  check(s2.type === 'http' && s2.bindType === 'API' && s2.httpApiCase.apiDetailId === 2002, '绑定步骤 bindType=API + apiDetailId');
  check(!!s2.httpApiCase.parameters.header.find((h) => h.name === 'Authorization' && h.value === 'Bearer {{shop_token}}'), 'Authorization 头注入');
  const s3 = scenPayload.steps[2];
  check(s3.httpApiCase.parameters.path.some((p) => p.name === 'id' && p.value === '{{order_id}}'), '路径参数 id={{order_id}}');
  // customHttp 传输：query 并入 URL、路径参数替换、header 保留
  const chDir = path.join(tmp, 'gen-customhttp');
  fs.cpSync(genWs, chDir, { recursive: true });
  const chScenFile = path.join(chDir, 'scenarios', 'design.json');
  const chScen = readJsonFile(chScenFile);
  const chStep = chScen.steps.find((s) => s.id === 'get-order');
  chStep.transport = 'customHttp';
  chStep.request.query = { fields: 'items' };
  writeJsonFile(chScenFile, chScen);
  r = run('gen-scenario-payloads.mjs', [chDir, 'scenarios/design.json', '--out', path.join(tmp, 'gen-ch')]);
  check(r.status === 0, 'customHttp 渲染退出码 0');
  const chPayload = readJsonFile(path.join(tmp, 'gen-ch', 'scenario-main.json'));
  const chHttp = chPayload.steps[2].customHttpRequest;
  check(chHttp.path === 'http://127.0.0.1:8080/orders/{{order_id}}?fields=items', 'customHttp：query 并入 URL + 路径参数替换');
  check(chHttp.parameters.query.length === 0 && !!chHttp.parameters.header.find((h) => h.name === 'Authorization'), 'customHttp：query 结构置空、header 保留');
  // 响亮失败：未知 transport
  const badTrDir = path.join(tmp, 'gen-badtransport');
  fs.cpSync(genWs, badTrDir, { recursive: true });
  const badTrScen = readJsonFile(path.join(badTrDir, 'scenarios', 'design.json'));
  badTrScen.steps[0].transport = 'weird';
  writeJsonFile(path.join(badTrDir, 'scenarios', 'design.json'), badTrScen);
  r = run('gen-scenario-payloads.mjs', [badTrDir, 'scenarios/design.json', '--out', path.join(tmp, 'gen-badtr')]);
  check(r.status === 1 && r.out.includes('未知 transport'), '未知 transport 响亮失败');

  /* ---------- 12. drift：六态分类 / 中止判据 / --force-drift / --drift-check（mock） ---------- */
  console.log('\n[12] drift 机制（六态 / 中止 / force / 审计）');
  function mockRun(args, stateFile) {
    const r2m = spawnSync(process.execPath, [mockScript, ...args], { encoding: 'utf8', env: { ...process.env, MOCK_APIFOX_STATE: stateFile } });
    return { status: r2m.status, out: (r2m.stdout || '') + (r2m.stderr || '') };
  }
  const driftSpecFile = path.join(firstWs, 'spec', 'openapi.json');
  const editSpec = (fn) => { const s = readJsonFile(driftSpecFile); fn(s); writeJsonFile(driftSpecFile, s); };
  const endpointIdOf = (key) => readJsonFile(path.join(firstWs, 'spec', 'endpoint-map.json'))[key];
  const humanEdit = async (key, patch) => {
    const f = path.join(tmp, 'human-patch.json');
    writeJsonFile(f, patch);
    const mr = mockRun(['endpoint', 'update', String(endpointIdOf(key)), '--file', f], firstMockState);
    return /"success":\s*true/.test(mr.out);
  };

  // A. clean 增量：云端无人动 → 正常写入
  editSpec((s) => { s.paths['/orders'].post.summary = '创建订单 v3'; });
  let rd = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes'], mockEnv);
  check(rd.status === 0 && rd.out.includes('增量导入] 1/1'), 'clean 增量：delta 全 clean，写入 1/1');
  check(rd.out.includes('云端快照已刷新'), '同步成功后刷新云端快照');
  const cloudHashA = readJsonFile(path.join(firstWs, 'sync', 'cloud-hash.json'));
  check(Object.keys(cloudHashA).length === 4, '快照 hash 覆盖全部接口');

  // B. 人工修改 → drift 跳过，云端保留人工版
  editSpec((s) => { s.paths['/orders'].post.summary = '创建订单 v4'; });
  check(await humanEdit('POST /orders', { description: '人工在网页上加的说明' }), '模拟人工修改（endpoint update description）');
  rd = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes'], mockEnv);
  check(rd.status === 0 && rd.out.includes('增量导入] 0/1'), 'drift 接口跳过，实际写入 0/1');
  check(rd.out.includes('人工修改过 → 跳过'), '报告标明 drift 原因');
  const mockB = readJsonFile(firstMockState);
  check(mockB.endpoints['POST /orders'].doc.description === '人工在网页上加的说明', '云端保留人工版本（未被覆盖）');
  check(readJsonFile(path.join(firstWs, 'sync', 'sync-state.json')).pendingDrift?.includes('POST /orders'), 'pendingDrift 记录被跳过的接口');
  check(rd.out.includes('收敛方式'), '输出收敛方式指引');

  // B2. pendingDrift 保护：快照已吸收人工版（判 clean），下轮 delta 仍不许静默覆盖
  editSpec((s) => { s.paths['/orders'].post.summary = '创建订单 v4b'; });
  rd = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes'], mockEnv);
  check(rd.status === 0 && rd.out.includes('增量导入] 0/1') && rd.out.includes('人工修改过 → 跳过'), 'pendingDrift 键被判 drift（不因快照吸收而静默覆盖）');

  // C. --force-drift 放行：标明放行类型并覆盖
  editSpec((s) => { s.paths['/orders'].post.summary = '创建订单 v5'; });
  rd = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes', '--force-drift', ' post   /orders '], mockEnv);
  check(rd.status === 0 && rd.out.includes('增量导入] 1/1'), '--force-drift 放行后写入 1/1');
  check(rd.out.includes('覆盖人工修改'), '报告标明放行类型=覆盖人工修改');
  const mockC = readJsonFile(firstMockState);
  check(!mockC.endpoints['POST /orders'].doc.description, '人工修改被显式覆盖（回到 spec 版）');
  check(!readJsonFile(path.join(firstWs, 'sync', 'sync-state.json')).pendingDrift?.includes('POST /orders'), 'force 写入后 pendingDrift 收敛');

  // D. 中断重跑：import 已生效但状态/快照未推进 → 判 already-written，不重复写入
  editSpec((s) => { s.paths['/orders/{id}'].get.summary = '查询订单 v2'; });
  const beforeImportsD = readJsonFile(firstMockState).imports.length;
  mockRun(['import', '--file', driftSpecFile], firstMockState); // 模拟上次运行跑到 import 后崩溃
  rd = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes'], mockEnv);
  check(rd.status === 0 && rd.out.includes('增量导入] 0/1'), '中断重跑：全部判 already-written，跳过重复写入');
  check(readJsonFile(firstMockState).imports.length === beforeImportsD + 1, '没有重复导入（imports 只含崩溃前那一次）');
  check(rd.out.includes('云端快照已刷新'), '中断重跑后快照刷新到真实云端');
  check(!rd.out.includes('no-op-suspected'), '真实中断不误报三方相等');
  const beforeNoOp = readJsonFile(driftSpecFile);
  editSpec(spec => {
    spec.paths['/orders'].post['x-apifox-folder'] = '仅本地变化';
    spec.paths['/orders/count'].get.summary = '临时正常变化';
  });
  rd = run('sync-apifox.mjs', [firstWs, '--plan-only'], mockEnv);
  const noOpPlan = readJsonFile(path.join(firstWs, 'sync/change-plan.json'));
  check(rd.out.includes('no-op-suspected') && noOpPlan.drift.aborts.length === 0
    && noOpPlan.drift.classification.some(item => item.diagnostic === 'no-op-suspected' && item.state === 'already-written'),
    '三方相等 + clean 不触发部分生效中止，保留诊断');
  writeJsonFile(driftSpecFile, beforeNoOp);
  const reordered = structuredClone(beforeNoOp);
  reordered.paths['/orders'].post = Object.fromEntries(Object.entries(reordered.paths['/orders'].post).reverse());
  check(!diffOpenApi(beforeNoOp, reordered).hasChanges, '仅对象键重排不进入 delta');

  // E. 阈值中止：3/4 drift（≥3 且 >30%）→ 警告 + 只写 clean
  check(await humanEdit('POST /orders', { description: '人工改 1' }), '人工修改 1/3');
  check(await humanEdit('POST /auth/register', { description: '人工改 2' }), '人工修改 2/3');
  check(await humanEdit('GET /orders/{id}', { description: '人工改 3' }), '人工修改 3/3');
  editSpec((s) => {
    s.paths['/orders'].post.summary = '创建订单 v6';
    s.paths['/auth/register'].post.summary = '注册 v6';
    s.paths['/orders/{id}'].get.summary = '查询订单 v6';
    s.paths['/orders/count'].get.summary = '统计订单 v6';
  });
  rd = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes'], mockEnv);
  check(rd.status === 2 && rd.out.includes('drift 数量异常') && rd.out.includes('核对 --project'), 'drift ≥3 且 >30% 触发中止并提示核对目标');
  check(!rd.out.includes('增量导入]') && readJsonFile(firstMockState).imports.length === beforeImportsD + 1, '--yes 不能越过异常中止');
  const mockE = readJsonFile(firstMockState);
  check(mockE.endpoints['POST /orders'].doc.description === '人工改 1', '3 个人工版本全部保留');

  // F. 快照缺失中止：云端被人工删掉一半
  const mockF = readJsonFile(firstMockState);
  delete mockF.endpoints['POST /auth/register'];
  delete mockF.endpoints['POST /orders'];
  writeJsonFile(firstMockState, mockF);
  editSpec((s) => { s.paths['/orders/{id}'].get.summary = '查询订单 v7'; });
  rd = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes'], mockEnv);
  check(rd.out.includes('在云端导出中不存在') && rd.out.includes('核对 --project'), '快照缺失 ≥30% 触发中止警告');

  // G. 混合态：上次导入部分生效（部分 ==期望 + 部分 ==快照）→ 警告“部分生效”
  const mixedWs = copySample('drift-mixed');
  let rg = run('build-openapi.mjs', [mixedWs]);
  const mixedState = path.join(tmp, 'mock-mixed-state.json');
  const mixedEnv = { APIFOX_CLI: mockCli, MOCK_APIFOX_STATE: mixedState };
  rg = run('sync-apifox.mjs', [mixedWs, '--yes'], mixedEnv);
  check(rg.status === 0 && rg.out.includes('首次同步完成'), '混合态测试准备：首次同步');
  const mixedSpecFile = path.join(mixedWs, 'spec', 'openapi.json');
  const ms = readJsonFile(mixedSpecFile);
  ms.paths['/orders'].post.summary = '订单 g1';
  ms.paths['/auth/register'].post.summary = '注册 g1';
  writeJsonFile(mixedSpecFile, ms);
  const miniDelta = { openapi: ms.openapi, info: ms.info, paths: { '/orders': { post: JSON.parse(JSON.stringify(ms.paths['/orders'].post)) } } };
  writeJsonFile(path.join(tmp, 'mixed-partial.json'), miniDelta);
  mockRun(['import', '--file', path.join(tmp, 'mixed-partial.json')], mixedState); // 只应用了 /orders 一个 → 部分生效
  rg = run('sync-apifox.mjs', [mixedWs, '--assume-changed', '--yes'], mixedEnv);
  check(rg.out.includes('上次导入可能部分生效') && rg.out.includes('==快照'), '混合态触发“部分生效”中止提示（含状态计数）');
  check(rg.status === 2 && !rg.out.includes('增量导入]'), '混合态下 --yes 不导入');
  const mixedSync = (...args) => run('sync-apifox.mjs', [mixedWs, '--assume-changed', ...args], mixedEnv);
  const oldRisk = rg.out.trim().split('\n').at(-1);
  const risk = mixedSync('--plan-only').out.trim().split('\n').at(-1);
  const mixedPlanFile = path.join(mixedWs, 'sync/change-plan.json');
  const savedPlan = readJsonFile(mixedPlanFile);
  const unsigned = structuredClone(savedPlan);
  delete unsigned.drift.confirmation;
  check(/^--confirm-risk=[a-f0-9]{8}$/.test(risk) && risk === `--confirm-risk=${hashStable(unsigned).slice(0, 8)}`
    && fs.readFileSync(path.join(mixedWs, 'sync/change-plan.md'), 'utf8').trim().endsWith(risk), '确认参数来自本轮计划摘要，固定为预览和报告末行');
  check(risk !== oldRisk && mixedSync('--yes', oldRisk).status !== 0, '重算同一计划废止旧值');
  check(mixedSync('--yes', risk, '--force-drift', 'POST', '/orders').status !== 0, '改变放行范围必须重审');
  writeJsonFile(mixedPlanFile, { ...savedPlan, projectId: 'changed' });
  check(mixedSync('--yes', risk).status !== 0, '落盘计划被修改拒绝执行');
  writeJsonFile(mixedPlanFile, savedPlan);
  writeJsonFile(mixedSpecFile, { ...ms, info: { ...ms.info, title: 'changed' } });
  check(mixedSync('--yes', risk).status !== 0, '非 operation 写入内容变化也需重新确认');
  writeJsonFile(mixedSpecFile, ms);
  const mixedCloud = readJsonFile(mixedState);
  const editedCloud = structuredClone(mixedCloud);
  editedCloud.endpoints['GET /orders/{id}'].doc.summary = '新云端变更';
  writeJsonFile(mixedState, editedCloud);
  check(mixedSync('--yes', risk).status !== 0 && readJsonFile(mixedState).imports.length === 2, '云端变化拒绝确认且所有无效确认均无导入');
  writeJsonFile(mixedState, mixedCloud);
  rg = mixedSync('--yes', risk);
  check(rg.status === 0 && rg.out.includes('增量导入] 1/2'), '逐次确认风险后只补写未生效的 1 个');
  check(mixedSync('--yes', risk).status !== 0 && !readJsonFile(mixedPlanFile).drift.confirmation, '消费后的确认值不可重用');

  // H. --drift-check：全量审计，零写入
  check(await humanEdit('GET /orders/count', { description: '审计前人工改的' }), '构造一个真实漂移接口');
  const importsBeforeH = readJsonFile(firstMockState).imports.length;
  const stateBeforeH = fs.readFileSync(path.join(firstWs, 'sync', 'sync-state.json'), 'utf8');
  rd = run('sync-apifox.mjs', [firstWs, '--drift-check'], mockEnv);
  check(rd.status === 0 && rd.out.includes('已漂移') && rd.out.includes('仅云端存在'), '--drift-check 输出审计分区');
  check(rd.out.includes('GET /orders/count') && rd.out.includes('审计前人工改的'), '审计含漂移接口与字段级 diff');
  check(rd.out.includes('快照有而云端无'), '审计报告快照缺失分区（云端被人工删除）');
  const snapshotAt = JSON.parse(stateBeforeH).cloudSnapshot.exportedAt;
  const reportText = fs.readFileSync(path.join(firstWs, 'sync/drift-report.md'), 'utf8');
  check([rd.out, reportText].every(text => /云端导出 \d{4}-\d\d-\d\dT\S+Z（模块 777/.test(text)
    && text.includes(`sync/cloud-snapshot.openapi.json ${snapshotAt}`)), '终端和报告标明本轮导出时刻、模块和真实快照来源');
  check(readJsonFile(firstMockState).imports.length === importsBeforeH, '--drift-check 零导入');
  check(fs.readFileSync(path.join(firstWs, 'sync', 'sync-state.json'), 'utf8') === stateBeforeH, '--drift-check 不改状态');

  const delWs = copySample('drift-delete');
  let ri = run('build-openapi.mjs', [delWs]);
  const delState = path.join(tmp, 'mock-delete-state.json');
  const delEnv = { APIFOX_CLI: mockCli, MOCK_APIFOX_STATE: delState };
  ri = run('sync-apifox.mjs', [delWs, '--yes'], delEnv);
  check(ri.status === 0 && ri.out.includes('首次同步完成'), '删除测试准备：首次同步');
  const delSpecFile = path.join(delWs, 'spec', 'openapi.json');
  const delMap = readJsonFile(path.join(delWs, 'spec', 'endpoint-map.json'));
  const delPatch = path.join(tmp, 'del-patch.json');
  writeJsonFile(delPatch, { description: '删除前被人工改了' });
  const delMr = mockRun(['endpoint', 'update', String(delMap['GET /orders/stream']), '--file', delPatch], delState);
  check(/"success":\s*true/.test(delMr.out), '待删接口被人工修改');
  const ds = readJsonFile(delSpecFile);
  delete ds.paths['/orders/stream'];
  writeJsonFile(delSpecFile, ds);
  ri = run('sync-apifox.mjs', [delWs, '--assume-changed', '--yes'], delEnv);
  check(ri.status === 2 && readJsonFile(delState).endpoints['GET /orders/stream'], '--yes 不替代逐条删除确认');
  for (const mode of ['partial', 'duplicate']) {
    ri = run('sync-apifox.mjs', [delWs, '--assume-changed', '--yes', '--confirm-delete=GET /orders/stream'], { ...delEnv, MOCK_LIST: mode });
    check(ri.status !== 0 && readJsonFile(delState).endpoints['GET /orders/stream']
      && readJsonFile(path.join(delWs, 'spec/endpoint-map.json'))['GET /orders/stream'] === delMap['GET /orders/stream'],
      `${mode} 列表不删除、不覆盖已核实映射`);
  }
  ri = run('sync-apifox.mjs', [delWs, '--assume-changed', '--yes', '--confirm-delete=get /Orders/stream'], delEnv);
  check(ri.status === 2 && readJsonFile(delState).endpoints['GET /orders/stream'], '路径大小写不同不能授权删除');
  ri = run('sync-apifox.mjs', [delWs, '--assume-changed', '--yes', '--confirm-delete= get   /orders/stream '], delEnv);
  check(ri.out.includes('人工修改过仍被确认删除'), '被手改接口删除时留痕提示');
  check(!readJsonFile(delState).endpoints['GET /orders/stream'], '确认删除后云端移除');
  ds.paths['/orders'].post.summary = '拒绝旧快照';
  writeJsonFile(delSpecFile, ds);
  writeJsonFile(path.join(delWs, 'sync/cloud-export-now.json'), ds);
  ri = run('sync-apifox.mjs', [delWs, '--assume-changed', '--yes'], { ...delEnv, MOCK_FAIL: 'export' });
  check(ri.status !== 0 && readJsonFile(delState).imports.length === 1, 'export 失败不复用旧文件');
  ri = run('sync-apifox.mjs', [apWsForAudit(), '--drift-check', '--yes'], delEnv);
  function apWsForAudit() {
    const auditWs = copySample('audit-only');
    run('build-openapi.mjs', [auditWs]);
    return auditWs;
  }
  check(ri.status !== 0 && readJsonFile(delState).imports.length === 1, '无基线审计不会误触发首次写入');

  /* ---------- 13. 执行器 apply-payloads：id 登记表 + 幂等重跑（mock） ---------- */
  console.log('\n[13] apply-payloads（登记表 / 幂等 / 重建 / 收养）');
  const apWs = copySample('apply-1');
  const extraWs = copySample('multi-scenario');
  const extra = readJsonFile(path.join(extraWs, 'scenarios/design.json'));
  extra.steps[0].request.headers = { 'X-Check': '{{not_extracted}}' };
  writeJsonFile(path.join(extraWs, 'scenarios/design-extra.json'), extra);
  const extraInventory = readJsonFile(path.join(extraWs, 'analysis/inventory.json'));
  extraInventory.endpoints.find(item => item.path === '/orders/{id}').params = [];
  writeJsonFile(path.join(extraWs, 'analysis/inventory.json'), extraInventory);
  const invalid = run('validate.mjs', [extraWs]);
  check(invalid.status !== 0 && invalid.out.includes('design-extra.json') && invalid.out.includes('not_extracted')
    && invalid.out.includes('缺少路径参数 id'), '校验额外场景的提取顺序和路径占位符');
  const { projectId, branch } = readJsonFile(path.join(apWs, 'config.json')).apifox;
  const syncTarget = path.join(apWs, 'sync/sync-state.json');
  writeJsonFile(syncTarget, { projectId, branch });
  writeJsonFile(path.join(apWs, 'spec', 'endpoint-map.json'), {
    'POST /auth/register': 2001, 'POST /orders': 2002, 'GET /orders/{id}': 2003, 'GET /orders/stream': 2004,
  });
  const caseOutDir = path.join(tmp, 'ap-cases');
  let ra = run('gen-case-payloads.mjs', [apWs, '--out', caseOutDir]);
  check(ra.status === 0 && ra.out.includes('已生成 3 个'), '渲染 3 个 case payload');
  const scenOutDir = path.join(tmp, 'ap-scenarios');
  ra = run('gen-scenario-payloads.mjs', [apWs, 'scenarios/design.json', '--out', scenOutDir]);
  check(ra.status === 0, '渲染 1 个 scenario payload');
  const apState = path.join(tmp, 'mock-apply-state.json');
  const apEnv = { APIFOX_CLI: mockCli, MOCK_APIFOX_STATE: apState };

  // 1) 首次执行：3 create + 登记表落盘
  const applyArgs = [apWs, '--cases', caseOutDir, '--scenarios', scenOutDir];
  writeJsonFile(path.join(caseOutDir, 'stale.json'), { name: 'stale' });
  ra = run('apply-payloads.mjs', applyArgs, apEnv);
  check(ra.status === 0 && ra.out.includes('预检 create 3') && ra.out.includes('--yes')
    && !readJsonFile(apState).calls.some(args => ['create', 'update'].includes(args[1])), '未确认只预检，显示计划数量');
  ra = run('apply-payloads.mjs', [...applyArgs, '--yes'], { ...apEnv, MOCK_FAIL: 'cli-schema validate' });
  check(ra.status !== 0 && !Object.keys(readJsonFile(apState).testCases || {}).length, '校验异常不写入');
  ra = run('apply-payloads.mjs', [...applyArgs, '--yes'], apEnv);
  check(ra.status === 0 && ra.out.includes('create 3') && ra.out.includes('create 1'), '首次执行 create 3 用例 + 1 场景');
  const reg1 = readJsonFile(path.join(apWs, 'tests', 'applied.json'));
  check(Object.keys(reg1).length === 3 && Object.values(reg1).every((e) => e.apifoxId), 'tests/applied.json 登记 3 条（designId → apifoxId）');
  const regS1 = readJsonFile(path.join(apWs, 'scenarios', 'applied.json'));
  check(Object.keys(regS1).length === 1, 'scenarios/applied.json 登记 1 条');
  check(Object.keys(readJsonFile(apState).testCases).length === 3, '云端 3 个用例');
  check(readJsonFile(apState).testScenarios && Object.keys(readJsonFile(apState).testScenarios).length === 1, '云端 1 个场景');

  // 2) 幂等重跑：全部 update，零新增
  ra = run('apply-payloads.mjs', [...applyArgs, '--yes'], apEnv);
  check(ra.status === 0 && ra.out.includes('update 3') && ra.out.includes('create 0') && ra.out.includes('重建 0'), '重跑判 update：零重复创建');
  check(Object.keys(readJsonFile(apState).testCases).length === 3, '重跑后云端仍是 3 个用例（无重复）');

  // 3) 远端已删除 → 重建并报告
  const apMock3 = readJsonFile(apState);
  const goneKey = Object.keys(apMock3.testCases)[0];
  delete apMock3.testCases[goneKey];
  writeJsonFile(apState, apMock3);
  ra = run('apply-payloads.mjs', [apWs, '--cases', caseOutDir, '--yes'], apEnv);
  check(ra.status === 0 && ra.out.includes('远端已删除，重新创建'), '登记在册但云端被删 → 重建并报告');
  const reg3 = readJsonFile(path.join(apWs, 'tests', 'applied.json'));
  const goneDesign = Object.keys(reg1).find(key => reg1[key].apifoxId === goneKey);
  check(reg3[goneDesign].apifoxId !== goneKey && readJsonFile(apState).testCases[reg3[goneDesign].apifoxId], '登记表已更新到新 id');

  // 4) 孤儿收养
  const reg4 = readJsonFile(path.join(apWs, 'tests', 'applied.json'));
  const orphanKey = Object.keys(reg4)[0];
  const orphanCloudId = reg4[orphanKey].apifoxId;
  delete reg4[orphanKey];
  writeJsonFile(path.join(apWs, 'tests', 'applied.json'), reg4);
  ra = run('apply-payloads.mjs', [apWs, '--cases', caseOutDir, '--adopt', '--yes'], apEnv);
  check(ra.status !== 0 && ra.out.includes('--confirm-adopt='), '--yes 不能替代收养确认');
  ra = run('apply-payloads.mjs', [apWs, '--cases', caseOutDir, '--adopt', '--yes', `--confirm-adopt=${orphanCloudId}`], apEnv);
  check(ra.status === 0 && ra.out.includes('收养') && !ra.out.includes('create 1'), '--adopt 唯一匹配收养孤儿（不重复创建）');
  check(readJsonFile(path.join(apWs, 'tests', 'applied.json'))[orphanKey]?.apifoxId === orphanCloudId, '收养后登记表恢复原 id');
  check(Object.keys(readJsonFile(apState).testCases).length === 3, '收养路径云端数量不变');

  // 4b) --adopt 非交互未确认 → 响亮失败
  const reg4b = readJsonFile(path.join(apWs, 'tests', 'applied.json'));
  delete reg4b[orphanKey];
  writeJsonFile(path.join(apWs, 'tests', 'applied.json'), reg4b);
  ra = run('apply-payloads.mjs', [apWs, '--cases', caseOutDir, '--adopt'], apEnv);
  check(ra.status === 1 && ra.out.includes('--confirm-adopt'), '--adopt 非交互未确认时响亮失败');

  // 5) 同名歧义：两个同名云端用例 → --adopt 拒绝收养
  const apMock5 = readJsonFile(apState);
  const dupSrc = apMock5.testCases[orphanCloudId];
  apMock5.testCases['tc-dup'] = { id: 'tc-dup', name: dupSrc.name, endpointId: dupSrc.endpointId, payload: dupSrc.payload };
  writeJsonFile(apState, apMock5);
  const orphanPayloadFile = path.join(caseOutDir, `${orphanKey}.json`);
  ra = run('apply-payloads.mjs', [apWs, '--cases', orphanPayloadFile, '--adopt', '--yes'], apEnv);
  check(ra.status === 1 && ra.out.includes('同名') && ra.out.includes('唯一'), '同名多条时 --adopt 响亮失败（宁可拒绝不误收养）');
  ra = run('apply-payloads.mjs', [apWs, '--cases', orphanPayloadFile, '--adopt', '--yes'], { ...apEnv, MOCK_FAIL: 'test-case list' });
  check(ra.status !== 0 && ra.out.includes('list 失败'), '查询失败不当成孤儿缺失');
  writeJsonFile(path.join(apWs, 'tests/applied.json'), reg3);
  run('gen-case-payloads.mjs', [apWs]);
  run('gen-scenario-payloads.mjs', [apWs]);
  ra = run('apply-payloads.mjs', [apWs, '--cases', '--yes'], { ...apEnv, MOCK_FAIL: 'test-case get' });
  check(ra.status !== 0 && Object.keys(readJsonFile(apState).testCases).length === 4, '查询失败不重建');
  ra = run('apply-payloads.mjs', [apWs, '--cases', '--yes'], apEnv);
  check(ra.status === 0 && !ra.out.includes('[test-scenario]'), '只处理显式选中的类型');
  const scenDesign = path.join(apWs, 'scenarios/design.json');
  const renamed = { ...readJsonFile(scenDesign), name: '改名后的场景' };
  writeJsonFile(scenDesign, renamed);
  const onlyScen = [apWs, '--scenarios', '--yes'];
  ra = run('apply-payloads.mjs', onlyScen, apEnv);
  check(ra.status !== 0 && ra.out.includes('重新渲染'), '拒绝旧渲染产物');
  run('gen-scenario-payloads.mjs', [apWs]);
  ra = run('apply-payloads.mjs', onlyScen, apEnv);
  check(ra.status === 0 && readJsonFile(apState).testScenarios[Object.values(regS1)[0].apifoxId].name === renamed.name, '改名保持原场景 ID');
  writeJsonFile(syncTarget, { projectId, branch: 'wrong' });
  check(run('apply-payloads.mjs', onlyScen, apEnv).status !== 0, '拒绝跨分支写入');
  writeJsonFile(syncTarget, { projectId, branch });
  writeJsonFile(scenDesign, { ...renamed, name: '新场景', id: 'new-flow' });
  run('gen-scenario-payloads.mjs', [apWs]);
  ra = run('apply-payloads.mjs', onlyScen, { ...apEnv, MOCK_FAIL: 'test-scenario update' });
  const newId = readJsonFile(path.join(apWs, 'scenarios/applied.json'))['new-flow']?.apifoxId;
  check(ra.status !== 0 && newId, '写步骤失败时元数据已登记');
  ra = run('apply-payloads.mjs', onlyScen, apEnv);
  check(ra.status === 0 && ra.out.includes('create 0') && readJsonFile(apState).testScenarios[newId].steps > 0, '重跑补齐步骤不重复创建');

  console.log('\n[14] 源码影响与复核基线');
  const impactWs = copySample('impact');
  const root = path.dirname(impactWs);
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const impact = (...args) => run('source-impact.mjs', [impactWs, ...args]);
  const impactReport = () => readJsonFile(path.join(impactWs, 'tmp/source-impact.json'));
  const focus = () => readJsonFile(path.join(impactWs, 'tmp/source-focus.json'));
  const invFile = path.join(impactWs, 'analysis/inventory.json');
  const fieldFile = path.join(impactWs, 'analysis/field-analysis.json');
  const sourceInv = readJsonFile(invFile);
  sourceInv.endpoints[2].dependencies = ['OrderMapper.xml'];
  sourceInv.endpoints[1].dependencies = ['OrderMapper.xml'];
  writeJsonFile(invFile, sourceInv);
  const fieldData = JSON.parse(fs.readFileSync(fieldFile, 'utf8')
    .replaceAll('AuthServiceImpl.register:', 'AuthServiceImpl.java:').replaceAll('OrderServiceImpl.create:', 'OrderServiceImpl.java:'));
  writeJsonFile(fieldFile, fieldData);
  const guard = 'src/main/java/com/example/auth/AuthInterceptor.java';
  const address = sourceInv.models.AddressDto.source;
  const sources = new Set([guard, 'src/main/java/com/example/config/WebConfig.java', 'OrderMapper.xml',
    'AuthServiceImpl.java', 'OrderServiceImpl.java', 'unmapped.txt',
    ...Object.values(sourceInv.models).map(model => model.source),
    ...sourceInv.endpoints.map(ep => ep.sourceRefs[0].split(':')[0])]);
  function editSource(name, text = 'changed') {
    const filename = path.join(root, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, text);
  }
  for (const name of sources) editSource(name, 'original');
  check(impact('--record').status !== 0, '非 Git 工作树不建立缓存');
  check(git('init', '-q').status === 0 && git('add', '--', ...sources).status === 0, '初始化隔离 Git 夹具');
  check(impact().out.includes('full') && impact('--record').status === 0 && impact().out.includes('hit 0/4'), '首次全量，显式记录后复用');
  editSource(address);
  check(impact().out.includes('partial 1/4') && impactReport().operations[0] === 'POST /orders', '未提交的嵌套模型变更命中下单');
  const scoped = focus();
  check(scoped.models.AddressDto && scoped.fields.some(field => field.operation === 'POST /orders')
    && scoped.schemes.some(scheme => scheme.id === 'shop-jwt') && scoped.endpoints.length === 2
    && scoped.endpoints.some(endpoint => endpoint.operationKey === 'POST /auth/register') && scoped.changed.includes(address),
    '局部分析只含命中接口和鉴权签发依赖，带嵌套模型和实际证据');
  editSource('OrderMapper.xml');
  check(impact().out.includes('partial 2/4') && impactReport().operations.includes('GET /orders/{id}'), '共享业务依赖触发两条复核，检查不推进缓存');
  editSource(guard);
  check(impact().out.includes('partial 4/4'), '鉴权变更覆盖签发和保护接口');
  check(impact('--record').status === 0, '复核后重新记录');
  editSource('unmapped.txt');
  check(impact().out.includes('full 4/4') && focus() === null, '已存在但未映射的文件修改回退全量并清除过期局部分析');
  editSource('unmapped.txt', 'original');
  editSource('NewRoute.java');
  check(impact().out.includes('full 4/4'), '未跟踪新文件回退全量');
  fs.unlinkSync(path.join(root, 'NewRoute.java'));
  editSource('other/AddressDto.java');
  check(impact('--record').status !== 0, '同名短引用拒绝记录');
  fs.unlinkSync(path.join(root, 'other/AddressDto.java'));
  fs.unlinkSync(path.join(root, address));
  check(impact().out.includes('full') && impact('--record').status !== 0, '删除证据源不误报命中');
  editSource(address);
  sourceInv.notes = 'changed';
  writeJsonFile(invFile, sourceInv);
  check(impact().out.includes('full') && impactReport().reason.includes('分析'), '分析变化要求复核');
  sourceInv.models.AddressDto.fields.push(sourceInv.models.AddressDto.fields[0]);
  writeJsonFile(invFile, sourceInv);
  check(impact('--record').status !== 0 && run('validate.mjs', [impactWs]).out.includes('字段 province 重复'), '原始模型同名字段不能被 Map 静默覆盖');
  sourceInv.models.AddressDto.fields.pop();
  writeJsonFile(invFile, sourceInv);
  fieldData.exclusionDefaults = { _global: [{ name: 'deleted', category: 'internal', reason: 'internal', evidence: [' '] }] };
  writeJsonFile(fieldFile, fieldData);
  check(impact('--record').status !== 0 && run('validate.mjs', [impactWs]).out.includes('缺少 evidence'), '全局排除缺证据不能推进缓存');

  console.log('\n[15] Skill 入口和引用');
  const skill = fs.readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8').replaceAll('\r\n', '\n');
  const refDir = path.join(skillRoot, 'references');
  const refs = fs.readdirSync(refDir).sort();
  const expected = ['apifox-cli', 'auth-analysis', 'dto-field-analysis', 'incremental-sync', 'local-stub',
    'openapi-contract', 'pitfalls', 'scenario-design', 'source-analysis', 'test-design'].map(name => `${name}.md`);
  check(skill.length <= 12000, `入口 ${skill.length} 字符，不超过硬上限`);
  check(JSON.stringify(refs) === JSON.stringify(expected), '参考文件严格为预定 10 份');
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] || '';
  const description = frontmatter.match(/^description: (.+)$/m)?.[1] || '';
  const intents = ['把项目接口写到 Apifox', '补接口文档', '分析复杂 DTO 请求体字段', '生成接口测试用例',
    '做多步场景用例', '增量同步接口文档', '分析接口变更影响'];
  const missingIntents = intents.filter(intent => !description.includes(intent));
  check(!missingIntents.length, `description 覆盖七类触发意图，缺失：${missingIntents.join('、') || '无'}`);
  const phases = Object.fromEntries(skill.split(/^### /m).slice(1)
    .filter(section => /^Phase \d+ /.test(section)).map(section => [section.split(' ')[1], section]));
  const criteria = [
    ['config.json', '授权', 'questions.md'], ['路由', '公开', 'authSchemeId', '源码证据'],
    ['嵌套', 'fields', 'excluded', '证据', 'validate', '退出码为 0'], ['spec/openapi.json', '源码', 'source-impact --record'],
    ['导出时间', '快照来源', '回读', 'pendingDrift'], ['validate', '断言', '依据', 'reports/run-summary.md', '跳过原因'],
    ['validate', '先提取后使用', '凭证注入', '步骤数'], ['实测', '本地桩', '源码推断', '未覆盖', '残留'],
  ];
  check(/未达完成判据.*停止/.test(skill), '判据不满足时停止后续操作');
  criteria.forEach((required, index) => {
    const gate = phases[index]?.split('完成判据：')[1] || '';
    const missing = required.filter(item => !gate.includes(item));
    check(!missing.length, `Phase ${index} 完成判据${missing.length ? `缺少：${missing.join('、')}` : '齐全'}`);
  });
  const safety = phases[0] || '';
  check(['不碰生产', '不泄露凭证', 'token', 'Cookie', '密码', '密钥', '不得写入', '工作区', '日志', '报告', '聊天',
    '占位符', '探测结果脱敏', '只记录位置', '字段名', 'Cookie 名'].every(item => safety.includes(item)), '预检明确凭证禁写范围、示例与探测白名单');
  check(/本轮 `--plan-only` 输出末行.*--confirm-risk=.*原样追加.*没有就不传/.test(phases[4]),
    '风险参数只来自本轮计划末行，缺省不传');
  const phase5 = phases[5] || '';
  check(['环境/配置', '夹具/数据', '用例/断言', '鉴权机制判断错误', '契约/文档不一致', '真实缺陷', '保留原断言',
    'reports/run-summary.md'].every(item => phase5.slice(0, 1300).includes(item)), '六类分诊、断言与报告要求紧邻 Phase 5');
  check(['代码库主人测试', '同框架迁移测试'].every(item => phases[2]?.includes(item))
    && phase5.includes('唯一写入口') && phase5.includes('apply-payloads.mjs'), '描述判据与唯一写入口在对应阶段');
  const designGuide = fs.readFileSync(path.join(refDir, 'test-design.md'), 'utf8');
  const example = JSON.parse(designGuide.match(/```json\s*([\s\S]*?)```/)?.[1] || '{}');
  const password = example.testCases?.[0]?.request?.body?.password;
  check(!validateSchema(example, loadSchemas()['test-design']).length
    && example.variables?.some(variable => password === `{{${variable.name}}}` && !('value' in variable)),
    '测试设计示例符合 schema，密码引用已声明的运行时变量，不落值');
  const docs = [skill, ...[...refs.map(name => `references/${name}`), 'README.md', 'README.en.md']
    .map(name => fs.readFileSync(path.join(skillRoot, name), 'utf8'))].join('\n');
  check(!/(?:description-style|preflight|failure-triage|cli-schema-cheatsheet|apifox-cli-map)\.md|test-(?:scenario|case) (?:create|update)\b/.test(docs), '无失效引用或直接写入指令');

  console.log('\n[16] drift 清单和往返回归');
  const manifest = fs.readFileSync(path.join(refDir, 'incremental-sync.md'), 'utf8').split('## 字段清单')[1] || '';
  const rows = [...manifest.matchAll(/^\| (\w+) \| ([^|]+) \|\r?$/gm)];
  const sorted = values => [...values].sort().join(' ');
  check(sorted(rows.map(row => row[1])) === sorted(Object.keys(DRIFT_FIELDS))
    && rows.every(([, name, fields]) => sorted(fields.split(/\s+/)) === sorted(DRIFT_FIELDS[name])), '字段与剥离文档逐层等于 DRIFT_FIELDS');
  const schemaFields = Object.fromEntries(DRIFT_FIELDS.schema.map(key => [key, 1]));
  Object.assign(schemaFields, { type: 'object', description: 'schema', nullable: true, required: ['key'], properties: {}, enum: [1], allOf: [], oneOf: [], anyOf: [] });
  const parameter = { name: 'id', in: 'query', deprecated: true, description: 'param', schema: schemaFields, example: 1 };
  const content = { 'application/json': { schema: schemaFields, example: 1, examples: { ok: { value: 1 } }, description: 'media' } };
  const complete = canonicalOperation({
    operationId: 'a', tags: ['a'], parameters: [parameter], requestBody: { description: 'request', $ref: '#/test', content },
    responses: { 200: { $ref: '#/test', headers: { test: {} }, content } },
  });
  const extracted = { operation: complete, parameter: complete.parameters[0], requestBody: complete.requestBody,
    response: complete.responses[200], media: complete.requestBody.content['application/json'], schema: complete.parameters[0].schema };
  check(Object.entries(extracted).every(([name, value]) => sorted(Object.keys(value)) === sorted(DRIFT_FIELDS[name])), '实际提取结果逐层覆盖清单');
  const canonicalHash = operation => hashStable(canonicalOperation(operation));
  const equal = (left, right) => canonicalHash(left) === canonicalHash(right);
  const paramOp = example => ({ parameters: [{ name: 'id', in: 'query', example }] });
  const other = { name: 'a', in: 'query' };
  const stripped = {
    'x-*': equal({ 'x-apifox-status': 'a', 'x-apifox-folder': 'b' }, {}),
    'tags.order': equal({ tags: ['a', 'b'] }, { tags: ['b', 'a'] }),
    'parameters.order': equal({ parameters: [other, parameter] }, { parameters: [parameter, other] }),
    'nullable.noType': equal({ parameters: [{ ...other, schema: { nullable: true } }] }, { parameters: [{ ...other, schema: { type: 'null' } }] }),
    'description.empty': equal({ description: '' }, {}),
    'response.headers.empty': equal({ responses: { 200: { headers: {} } } }, { responses: { 200: {} } }),
    'parameter.example.empty': equal(paramOp(''), paramOp(undefined)),
    'parameter.example.string': equal(paramOp(1), paramOp('1')),
  };
  check(sorted(Object.keys(stripped)) === sorted(DRIFT_FIELDS.normalize) && Object.values(stripped).every(Boolean)
    && !equal(paramOp(1), paramOp(2)) && !equal({ tags: ['a'] }, { tags: ['b'] }) && !equal({ description: 'text' }, {}),
    '逐项验证规范化，真实示例、标签和描述变化仍可检出');
  check(normalizeOperationKey('  post\t /Orders/ ') === 'POST /Orders/', '规范化不改变路径');
  const roundtrip = inject => spawnSync(process.execPath, [path.join(__dirname, 'roundtrip.mjs')], {
    encoding: 'utf8', env: { ...process.env, APIFOX_CLI: mockScript, MOCK_APIFOX_STATE: path.join(tmp, `rt-${inject}.json`),
      MOCK_ROUNDTRIP_DIFF: inject, TMP: tmp, TEMP: tmp, TMPDIR: tmp },
  });
  const success = roundtrip('');
  check(success.status === 0 && success.stdout.includes('roundtrip 全部通过'), '完整 mock 往返成功');
  const failure = roundtrip('inject');
  const diffFile = fs.readdirSync(tmp).find(name => name.endsWith('-first-diff.json'));
  const evidence = diffFile && readJsonFile(path.join(tmp, diffFile));
  check(failure.status === 1 && failure.stderr.includes('roundtrip-baseline.md') && evidence?.differences.length === 1
    && evidence.differences[0].pointer === '/summary' && evidence.differences[0].key === 'POST /auth/register'
    && !JSON.stringify(evidence).includes('sensitive-fixture-value'), '故意制造回归，首差异保留字段位置、不泄露值');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n✗ selftest 失败 ${failed} 项` : '\n✓ selftest 全部通过');
process.exit(failed ? 1 : 0);
