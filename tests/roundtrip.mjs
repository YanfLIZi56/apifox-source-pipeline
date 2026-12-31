#!/usr/bin/env node
/**
 * Round-trip 经验性验证（真实云端，可重复执行）：
 *   验证 sync-apifox 的 drift 规范化清单是否仍然成立——剥离清单有效性绑定 Apifox CLI 版本，
 *   CLI 升级后请重跑本脚本。
 *
 * 前置：apifox CLI 已登录。默认打在 drift 实验项目（勿删；与本 skill 真实项目隔离）。
 * 用法：node tests/roundtrip.mjs（仅内置夹具与指定 AI 实验分支）
 *
 * 覆盖（对应 plan 定稿的五组验证）：
 *   1. 同内容重复 import → export：规范化 hash 单向稳定；
 *   2. 往返：export → 再 import → 再 export：hash 不变（真实流程是 import→export，只测单向不够）；
 *   3. 期望可比性：canonical(cloud export) == canonical(我方 spec) 逐接口成立（already-written 判定的根基）；
 *   4. 剥离清单行为用例：只在被剥离字段上不同的 spec 变体 → 导入后 hash 相等（顺序/空壳/x-* 注入不误报）；
 *   5. 人工修改模拟：endpoint update 改 description → drift 检出 + --force-drift 语义（调 sync-apifox 走真实链路）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { spawnSync } from 'node:child_process';
import { operationsOf, hashesOf, stableStringify, diffText } from '../scripts/lib/drift.mjs';
import { readJson, writeJson } from '../scripts/lib/common.mjs';
import { makeSpawnCli, parseLooseJsonOut } from '../scripts/lib/cli.mjs';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const PROJECT = opt('--project', '9194083');        // drift 实验项目（勿删）
const BRANCH = opt('--branch', 'ai/20261231-from-main-roundtrip');
if (PROJECT !== '9194083' || BRANCH !== 'ai/20261231-from-main-roundtrip' || args.includes('--spec')) throw new Error('仅允许实验项目的指定 AI 分支及内置夹具');
const CLI = process.env.APIFOX_CLI || 'apifox';
const spawnCli = makeSpawnCli(CLI);
const branches = parseLooseJsonOut(spawnCli(['branch', 'list', '--project', PROJECT, '--type', 'ai']).stdout);
if (!branches?.success || !branches.data.some(branch => String(branch.projectId) === PROJECT && branch.name === BRANCH && branch.isAiWritableBranch && !branch.isMain)) throw new Error('未确认可写 AI 实验分支，停止');
const af = (cliArgs) => spawnCli([...cliArgs, '--project', PROJECT, '--branch', BRANCH]);
const afJson = (cliArgs) => {
  const r = af(cliArgs);
  const s = (r.stdout || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  try { return { ok: r.status === 0 && b > a, json: a >= 0 ? JSON.parse(s.slice(a, b + 1)) : null, raw: s }; } catch { return { ok: false, json: null, raw: s }; }
};

/* ---- 准备 spec：默认从 selftest fixture 构建（含嵌套对象/约束/鉴权/流式，形态足够多样） ---- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apifox-roundtrip-'));
const report = `${tmp}-first-diff.json`;
const version = spawnCli(['--version']).stdout?.trim() || 'unknown';
function changedFields(before, after, pointer = '') {
  if (stableStringify(before) === stableStringify(after)) return [];
  if (before && after && typeof before === 'object' && typeof after === 'object' && Array.isArray(before) === Array.isArray(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap(key => changedFields(before[key], after[key], `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`));
  }
  return [{ pointer, change: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed' }];
}
function check(ok, stage, differences = []) {
  if (ok) { console.log(`  ✓ ${stage}`); return; }
  writeJson(report, { at: new Date().toISOString(), version, project: PROJECT, branch: BRANCH, module: MODULE_ID, stage, differences });
  throw new Error(`roundtrip 失败：${stage}`);
}
function compare(stage, expected, actual, onlyKeys) {
  const before = operationsOf(expected);
  const after = operationsOf(actual);
  const keys = onlyKeys ?? [...new Set([...before.keys(), ...after.keys()])].sort();
  const differences = keys.flatMap(key => changedFields(before.get(key), after.get(key)).map(field => ({ key, ...field })));
  check(!differences.length, stage, differences);
}
const ws = path.join(tmp, '.apifox-agent');
const SPEC_FILE = path.join(ws, 'spec/openapi.json');
{
  fs.mkdirSync(path.join(ws, 'analysis'), { recursive: true });
  fs.cpSync(path.join(SKILL_ROOT, 'tests/fixtures/sample/.apifox-agent/config.json'), path.join(ws, 'config.json'));
  fs.cpSync(path.join(SKILL_ROOT, 'tests/fixtures/sample/.apifox-agent/analysis'), path.join(ws, 'analysis'), { recursive: true });
  const b = spawnSync(process.execPath, [path.join(SKILL_ROOT, 'scripts/build-openapi.mjs'), ws], { encoding: 'utf8' });
  if (b.status !== 0) { console.error('✗ fixture spec 构建失败: ' + b.stdout + b.stderr); process.exit(1); }
  const config = readJson(path.join(ws, 'config.json'));
  Object.assign(config.apifox, { projectId: Number(PROJECT), branch: BRANCH, writeMode: 'ai-branch', environmentId: null });
  writeJson(path.join(ws, 'config.json'), config);
}
const spec = JSON.parse(fs.readFileSync(SPEC_FILE, 'utf8'));
/* 模块定位：import 按 info.title 落到同名模块，export 默认只导「默认模块」——必须定位目标模块（与 sync-apifox.exportCloudSpec 同规则） */
function cloudModuleId() {
  const r = spawnCli(['project', 'settings', 'get', '--project', PROJECT]);
  const s = r.stdout || '';
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  let servers = [];
  try { servers = JSON.parse(s.slice(a, b + 1))?.data?.servers || []; } catch { /* fallthrough */ }
  for (const sv of servers) if (sv && sv.moduleId != null && String(sv.id) !== 'default') return String(sv.moduleId);
  return null;
}
const MODULE_ID = cloudModuleId();
console.log(`  目标模块：${MODULE_ID || '默认模块（未发现独立模块）'}`);
const exportTo = (file) => {
  if (fs.existsSync(file)) fs.rmSync(file);
  const cliArgs = ['export', '--format', 'openapi', '--oas-version', '3.0'];
  if (MODULE_ID) cliArgs.push('--module-id', MODULE_ID);
  cliArgs.push('--output', file);
  const r = af(cliArgs);
  if (r.status !== 0 || !fs.existsSync(file) || parseLooseJsonOut(r.stdout)?.success === false) throw new Error('实验项目导出失败');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};
const importFile = (file) => {
  const r = afJson(['import', '--format', 'openapi', '--file', file, '--module-import-mode', 'match-name', '--overwrite-mode', 'overwrite']);
  if (!r.ok || !r.json?.success) throw new Error('import 失败: ' + (r.json?.error?.code || '返回异常'));
};
const specHashes = (s) => hashesOf(operationsOf(s));

console.log(`\n[roundtrip] 项目 ${PROJECT} 分支 ${BRANCH}（CLI: ${version}）`);

/* 1+2+3. import → export 稳定 / 往返稳定 / 与我方 spec 规范化等价 */
console.log('\n[1] 首次 import + export');
try {
  importFile(SPEC_FILE);
  try { runTests(); }
  finally {
    writeJson(SPEC_FILE, spec);
    importFile(SPEC_FILE);
  }
  console.log('\n✓ roundtrip 全部通过（当前 CLI 与夹具）');
} catch (error) {
  if (!fs.existsSync(report)) writeJson(report, { at: new Date().toISOString(), version, project: PROJECT, branch: BRANCH, module: MODULE_ID, stage: '执行或恢复异常，未取得可比字段', differences: [] });
  console.error(error.message);
  console.error(`首次差异：${report}`);
  console.error('停止验收。按 tests/roundtrip-baseline.md 人工归类，禁止直接放宽剥离清单。');
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

function runTests() {
const exp1 = exportTo(path.join(tmp, 'exp1.json'));
importFile(SPEC_FILE); // 重复 import 同内容
const exp2 = exportTo(path.join(tmp, 'exp2.json'));
compare('同内容重复 import → export 规范化稳定', exp1, exp2);

importFile(path.join(tmp, 'exp2.json')); // 往返：把导出再 import
const exp3 = exportTo(path.join(tmp, 'exp3.json'));
compare('往返（export → import → export）稳定', exp1, exp3);
compare('canonical(cloud) == canonical(spec)', spec, exp1, [...operationsOf(spec).keys()]);

/* 4. 剥离清单行为用例：只在被剥离字段上不同的 spec 变体 → 导入后 hash 相等 */
console.log('\n[2] 剥离清单行为用例（不误报）');
const variantA = JSON.parse(JSON.stringify(spec));
{ // 属性顺序不同（Apifox 以 x-apifox-orders 记录 UI 顺序）
  const props = variantA.paths['/auth/register'].post.requestBody.content['application/json'].schema.properties;
  const reordered = {};
  for (const k of ['captcha', 'nickname', 'password', 'phone']) reordered[k] = props[k];
  variantA.paths['/auth/register'].post.requestBody.content['application/json'].schema.properties = reordered;
}
const variantB = JSON.parse(JSON.stringify(spec));
{ // 空壳字段：在“原本没有参数级 example”的 Authorization 头参数上补空串（真实 import 会注入这种空壳）
  const authParam = variantB.paths['/orders/{id}'].get.parameters.find((q) => q.name === 'Authorization');
  authParam.example = '';
  variantB.paths['/orders/{id}'].get.description = '';
}
const vFileA = path.join(tmp, 'variant-a.json');
const vFileB = path.join(tmp, 'variant-b.json');
fs.writeFileSync(vFileA, JSON.stringify(variantA, null, 2));
fs.writeFileSync(vFileB, JSON.stringify(variantB, null, 2));
importFile(vFileA);
compare('属性顺序差异不产生 drift', exp1, exportTo(path.join(tmp, 'exp-a.json')), ['POST /auth/register']);
importFile(vFileB);
compare('空 description / 空参数 example 不产生 drift', exp1, exportTo(path.join(tmp, 'exp-b.json')), ['GET /orders/{id}']);

/* 5. 人工修改模拟：真实链路检出 drift */
console.log('\n[3] 人工修改 → drift 检出（真实链路）');
importFile(SPEC_FILE); // 云端恢复 spec 基线
const base = exportTo(path.join(tmp, 'exp-base.json'));
const syncFile = name => path.join(ws, 'sync', name);
writeJson(syncFile('cloud-snapshot.openapi.json'), base);
writeJson(syncFile('cloud-hash.json'), specHashes(base));
writeJson(syncFile('sync-state.json'), { projectId: PROJECT, branch: BRANCH });
writeJson(syncFile('baseline.openapi.json'), spec);
const sync = (...extra) => {
  const result = spawnSync(process.execPath, [path.join(SKILL_ROOT, 'scripts/sync-apifox.mjs'), ws, '--assume-changed', '--yes', ...extra], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error((result.stdout + result.stderr).slice(-800));
  return result.stdout;
};
const changed = structuredClone(spec);
changed.paths['/auth/register'].post.summary += ' v2';
writeJson(SPEC_FILE, changed);
importFile(SPEC_FILE);
check(sync().includes('增量导入] 0/1') && !fs.existsSync(syncFile('openapi-delta.json')), '中断重跑不重复导入');
writeJson(SPEC_FILE, spec);
const rList = afJson(['endpoint', 'list']);
const list = Array.isArray(rList.json?.data) ? rList.json.data : [];
const target = list.find((e) => String(e.method).toUpperCase() === 'POST' && e.path === '/auth/register');
if (!target) check(false, '找不到目标接口');
else {
  const patch = path.join(tmp, 'human.json');
  fs.writeFileSync(patch, JSON.stringify({ description: '人工在网页端加的说明（roundtrip）' }, null, 2));
  for (const command of [['get', 'endpoint-update'], ['validate', 'endpoint-update', '--file', patch]]) {
    const result = parseLooseJsonOut(spawnCli(['cli-schema', ...command]).stdout);
    if (!result?.success || (command[0] === 'validate' && !result.data.valid)) throw new Error('endpoint-update 校验失败');
  }
  const rUpd = afJson(['endpoint', 'update', String(target.id), '--file', patch]);
  check(rUpd.ok && rUpd.json?.success, '模拟人工修改（endpoint update description）');
  const expH = exportTo(path.join(tmp, 'exp-human.json'));
  const hH = specHashes(expH);
  const hBase = specHashes(JSON.parse(fs.readFileSync(path.join(tmp, 'exp-base.json'), 'utf8')));
  check(hH['POST /auth/register'] !== hBase['POST /auth/register'], '规范化 hash 检出人工修改（description 不在剥离清单）');
  const d = diffText(operationsOf(JSON.parse(fs.readFileSync(path.join(tmp, 'exp-base.json'), 'utf8'))).get('POST /auth/register'), operationsOf(expH).get('POST /auth/register'));
  check(d.some((x) => x.includes('description')), '字段级 diff 定位到 description');
  const skipped = sync();
  check(skipped.includes('增量导入] 0/1') && fs.readFileSync(syncFile('drift-report.md'), 'utf8').includes('description') && readJson(syncFile('sync-state.json')).pendingDrift.includes('POST /auth/register'), '同步器跳过人工修改并报告字段差异');
  changed.paths['/auth/register'].post.summary += ' v3';
  writeJson(SPEC_FILE, changed);
  const forced = sync('--force-drift', 'POST /auth/register');
  check(forced.includes('覆盖人工修改'), '指定接口放行');
  compare('放行后回读一致', changed, readJson(syncFile('cloud-snapshot.openapi.json')), ['POST /auth/register']);
}

}
