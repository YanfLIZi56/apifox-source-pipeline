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

  /* ---------- 4b. 非首次 sync --plan-only（离线）：无变化 & 有变化 & 项目不匹配护栏 ---------- */
  console.log('\n[4b] sync-apifox --plan-only（已有状态，离线）');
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
  r2 = run('sync-apifox.mjs', [ws2, '--plan-only']);
  check(r2.status === 0 && r2.out.includes('接口变化：新增 0 / 修改 0 / 删除 0'), '无变化的非首次 plan-only 输出 0 变化');
  check(fs.existsSync(path.join(ws2, 'sync', 'change-plan.md')), '生成 sync/change-plan.md');
  // 改一处 spec 触发 diff（只改候选文件，不动 baseline）
  const nextSpec = JSON.parse(fs.readFileSync(path.join(ws2, 'spec', 'openapi.json'), 'utf8'));
  nextSpec.paths['/orders'].post.parameters.push({ name: 'tenantId', in: 'query', required: true, schema: { type: 'string' } });
  fs.writeFileSync(path.join(ws2, 'spec', 'openapi.json'), JSON.stringify(nextSpec, null, 2));
  r2 = run('sync-apifox.mjs', [ws2, '--plan-only']);
  check(r2.status === 0 && r2.out.includes('接口变化：新增 0 / 修改 1 / 删除 0') && r2.out.includes('破坏性 1'), '有变更时 plan-only 输出修改 1/破坏性 1（不写入、不推进状态）');
  check(fs.readFileSync(path.join(ws2, 'sync', 'change-plan.md'), 'utf8').includes('tenantId'), 'change-plan.md 列出 tenantId');
  const stateAfter = JSON.parse(fs.readFileSync(path.join(ws2, 'sync', 'sync-state.json'), 'utf8'));
  check(!stateAfter.lastSyncCommit, 'plan-only 不改 state（lastSyncCommit 仍为空）');
  // 项目 ID 与状态不一致的护栏
  const cfgFile = path.join(ws2, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); cfg.apifox.projectId = 99999; fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  r2 = run('sync-apifox.mjs', [ws2, '--plan-only']);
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
  const mockScript = path.join(__dirname, 'mock-apifox.mjs');
  const mockCli = makeMockCli(path.join(tmp, 'mock cli'), mockScript);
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
  r = run('sync-apifox.mjs', [firstWs, '--assume-changed', '--yes'], mockEnv);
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
  check(mock2.calls.some((c) => c[0] === 'endpoint' && c[1] === 'delete' && c[2] === removedId), '被删接口按 endpointId 调用 endpoint delete');
  const syncState2 = readJsonFile(path.join(firstWs, 'sync', 'sync-state.json'));
  check(syncState2.history.length === 2 && syncState2.history[1].mode === 'incremental' && !!syncState2.lastSync?.at, '增量后 sync-state 历史/时间更新');
  const baseline2 = readJsonFile(path.join(firstWs, 'sync', 'baseline.openapi.json'));
  check(!baseline2.paths['/orders/stream'] && !!baseline2.paths['/orders/count'], '增量后基线更新为新 spec');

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
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n✗ selftest 失败 ${failed} 项` : '\n✓ selftest 全部通过');
process.exit(failed ? 1 : 0);
