#!/usr/bin/env node
/**
 * 通用 Apifox 接口文档同步门禁（无任何项目硬编码，全部来自 .apifox-agent/config.json）
 *
 * 流程：
 *   1. 首次（sync/sync-state.json 不存在）：确认后全量导入 spec/openapi.json；记录 firstSync（时间 + 源码 Git 提交），
 *      保存基线 sync/baseline.openapi.json 与快照。--plan-only 时只打印首次计划，不写入。
 *   2. 之后：对比基线与最新 spec/openapi.json（契约 diff），并查看源码仓库 Git 提交：
 *      - 有新提交：列出提交与接口变化；询问确认后【增量】：
 *          · drift 审计：export 云端全量 → 与「上次同步后云端快照」和「本次规范化期望」三方比对，
 *            delta 内接口六态分类（clean / already-written / drift / conflict-create / conflict-resurrect / new），
 *            只把 clean + new（及 --force-drift 放行的）拼成 delta 导入；人工修改/冲突一律跳过并报告
 *          · removed 的接口按 endpointId 调 `apifox endpoint delete`（被手改过的逐条列出确认）
 *          · 更新 endpoint-map / 云端快照与 hash / 基线 / sync-state
 *      - 无新提交，或源码目录不是 Git 仓库：询问用户"最近是否改过接口"；答否则不动，答是则分析并再次确认
 *   3. 任何写入都要确认：交互终端 y/N；非交互环境必须显式 --yes（无新提交/无 Git 时先加 --assume-changed 回答"有改动"）。
 *      确认摘要固定打印四个值：目标项目名 / 分支 / 云端接口数 / 快照接口数（拦截写错目标）。
 *
 * 独立模式：
 *   --drift-check            只审计不写入：报告 drifted / 仅云端存在 / 快照缺失 / 仅 spec 存在
 *   --force-drift <key...>   放行指定接口的人工修改/冲突（报告标明放行类型）；全量强制需 --force-drift --all
 *
 * 用法:
 *   node sync-apifox.mjs [.apifox-agent] [--plan-only] [--yes] [--assume-changed]
 *                        [--drift-check] [--force-drift <operationKey...|all>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline/promises';
import { parseArgs, readJson, writeJson, writeText, parseLooseJson, scenarioFiles } from './lib/common.mjs';
import { diffOpenApi } from './openapi-diff.mjs';
import { makeSpawnCli } from './lib/cli.mjs';
import { operationsOf, hashesOf, hashStable, classifyDelta, abortReasons, diffText, normalizeOperationKey } from './lib/drift.mjs';

const FORCE_KEYS = new Set();
const confirmedDeletes = new Set();
let FORCE_ALL = false;
function syncArgs(args) {
  const remaining = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const option = /^(--force-drift|--confirm-delete)(?:=(.*))?$/.exec(arg);
    if (!option) {
      if (arg === '--all') die('--all 仅可紧跟 --force-drift');
      remaining.push(arg);
      continue;
    }
    const force = option[1] === '--force-drift';
    if (force && option[2] === undefined && args[index + 1] === '--all') {
      FORCE_ALL = true;
      index++;
      continue;
    }
    let raw = option[2];
    do {
      if (raw === undefined) raw = args[++index];
      if (!raw || raw.startsWith('--')) die(`${option[1]} 需要 operationKey，如 "POST /orders"`);
      if (/^[a-z]+$/i.test(raw) && args[index + 1]?.startsWith('/')) raw += ` ${args[++index]}`;
      try { (force ? FORCE_KEYS : confirmedDeletes).add(normalizeOperationKey(raw)); }
      catch (error) { die(error.message); }
      raw = undefined;
    } while (force && option[2] === undefined && args[index + 1] && !args[index + 1].startsWith('--'));
  }
  if (FORCE_ALL && FORCE_KEYS.size) die('不能同时放行全部和指定接口');
  if (remaining.filter(arg => arg.startsWith('--confirm-risk=')).length > 1) die('只能指定一个风险确认值');
  return parseArgs(remaining);
}
const { workspace: WS, flags, opts } = syncArgs(process.argv.slice(2));
const PLAN_ONLY = flags.has('plan-only') || flags.has('plan');
const YES = flags.has('yes') || flags.has('confirm') || flags.has('-y');
const ASSUME_CHANGED = flags.has('assume-changed');
const DRIFT_CHECK = flags.has('drift-check');
const CLI = process.env.APIFOX_CLI || 'apifox';

const riskArg = opts['confirm-risk'];
if (flags.has('confirm-risk') || (riskArg !== undefined && (!/^[0-9a-f]{8}$/.test(riskArg) || PLAN_ONLY || DRIFT_CHECK))) {
  die('风险确认只能在执行时使用上次计划末行的 --confirm-risk 参数');
}

const PROJECT_ROOT = path.dirname(WS);
const nowIso = () => new Date().toISOString();
const relWs = (p) => path.relative(WS, p).replace(/\\/g, '/');

function die(msg) { console.error('✗ ' + msg); process.exit(1); }
function loadConfig() {
  const file = path.join(WS, 'config.json');
  if (!fs.existsSync(file)) die(`找不到 ${file}，请先按 skill 流程初始化工作区`);
  return readJson(file);
}
const config = loadConfig();
const PROJECT = String(config.apifox?.projectId ?? '');
if (!PROJECT) die('config.json 缺少 apifox.projectId');
const BRANCH = config.apifox?.branch || null;
const ENV_ID = config.apifox?.environmentId != null ? String(config.apifox.environmentId) : '';
const BASE_URL = config.apifox?.baseUrl || config.openapi?.servers?.[0]?.url || '';
const SOURCE_ROOT = path.resolve(PROJECT_ROOT, config.project?.sourceRoot || '.');
const REPO_ROOT = path.resolve(PROJECT_ROOT, config.project?.repoRoot || SOURCE_ROOT);

const SPEC_FILE = path.join(WS, 'spec/openapi.json');
const SPEC_MAP = path.join(WS, 'spec/endpoint-map.json');
const SYNC_DIR = path.join(WS, 'sync');
const STATE_FILE = path.join(SYNC_DIR, 'sync-state.json');
const BASELINE_FILE = path.join(SYNC_DIR, 'baseline.openapi.json');
const CLOUD_SNAPSHOT_FILE = path.join(SYNC_DIR, 'cloud-snapshot.openapi.json'); // 上次同步成功后的云端导出（drift 基线；绝不是 spec）
const CLOUD_HASH_FILE = path.join(SYNC_DIR, 'cloud-hash.json');                 // operationKey → 规范化 hash
const DRIFT_REPORT_FILE = path.join(SYNC_DIR, 'drift-report.md');
const SNAPSHOT_DIR = path.join(SYNC_DIR, 'snapshots');
const PLAN_JSON = path.join(SYNC_DIR, 'change-plan.json');
const PLAN_MD = path.join(SYNC_DIR, 'change-plan.md');

const spawnCli = makeSpawnCli(CLI);

function af(args) {
  const full = [...args, '--project', PROJECT];
  if (BRANCH) full.push('--branch', BRANCH);
  return spawnCli(full);
}
function needConfirmExit(hint) {
  console.log('\n当前不是交互终端，无法询问确认。');
  console.log('分析结果见 sync/change-plan.md（机器可读 sync/change-plan.json）');
  console.log('审阅后请显式确认再执行：');
  console.log('  ' + hint);
  process.exit(2);
}
async function ask(question) {
  if (!process.stdout.isTTY || !process.stdin.isTTY) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return a === 'y' || a === 'yes' || a === '是';
  } finally { rl.close(); }
}

/* ================= 环境 baseUrls（解决模块级 server id 导致 http:/// 的问题） ================= */
function validPayload(schema, file) {
  const result = spawnCli(['cli-schema', 'validate', schema, '--file', file]);
  const parsed = parseLooseJson(result.stdout);
  return result.status === 0 && parsed?.success === true && parsed.data?.valid === true;
}

function syncEnvironment() {
  if (!ENV_ID || !BASE_URL) return;
  const ps = spawnCli(['project', 'settings', 'get', '--project', PROJECT]);
  const psJson = parseLooseJson(ps.stdout);
  const servers = psJson?.data?.servers;
  if (ps.status !== 0 || !psJson?.success || !Array.isArray(servers)) { console.log('无法确认服务列表，跳过环境更新'); return; }
  const baseUrls = { default: BASE_URL };
  for (const sv of servers) {
    if (sv.id) baseUrls[String(sv.id)] = BASE_URL;
    if (sv.moduleId) baseUrls[String(sv.moduleId)] = BASE_URL;
  }
  const envFile = path.join(SYNC_DIR, 'environment-update.json');
  writeJson(envFile, { baseUrl: BASE_URL, baseUrls });
  if (!validPayload('environment-update', envFile)) { console.log('环境 baseUrls 同步跳过（schema 校验失败）'); return; }
  const upd = af(['environment', 'update', ENV_ID, '--file', envFile]);
  const uj = parseLooseJson(upd.stdout);
  if (upd.status === 0 && uj?.success) console.log(`已同步环境 ${ENV_ID} 的 baseUrls（${Object.keys(baseUrls).length} 项）`);
  else console.log('环境 baseUrls 同步失败（不影响接口导入）:', uj?.error?.code || '返回异常');
}

function endpointMap() {
  // 不传分页参数：CLI 默认全量返回；只传 --page-size 500 时只会返回第 1 页（>500 接口会被截断）
  const r = af(['endpoint', 'list']);
  const j = parseLooseJson(r.stdout);
  const list = Array.isArray(j?.data) ? j.data : j?.data?.items;
  if (r.status !== 0 || j?.success !== true || !Array.isArray(list) || j.data.hasMore || j.data.total > list.length) {
    throw new Error('Apifox 接口列表异常或不完整');
  }
  const map = {};
  const ids = new Set();
  for (const ep of list) {
    if (!ep?.id || typeof ep.method !== 'string' || !ep.method.trim() || typeof ep.path !== 'string' || !ep.path) {
      throw new Error('接口列表缺少 ID、方法或路径');
    }
    const key = normalizeOperationKey(`${ep.method.trim()} ${ep.path}`);
    if (key !== `${ep.method.trim().toUpperCase()} ${ep.path}`) throw new Error('接口路径含多余空白');
    if (map[key] || ids.has(String(ep.id))) throw new Error(`接口映射不唯一：${key}，请核对模块和分支`);
    map[key] = ep.id;
    ids.add(String(ep.id));
  }
  return map;
}

/* ================= endpoint serverId 绑定（导入后 serverId 为空 → 运行时 baseUrl 解析为 http:///path） =================
 * OpenAPI 导入可能让 endpoint 的 serverId 为空串，Apifox 运行器解析不到环境 baseUrl（表现为请求地址 http:///path）。
 * 仅检查本轮实际写入的接口，已有绑定的不改。 */
function bindEndpointServers(map, written) {
  const keys = [...written].filter(key => map[key]);
  if (!keys.length) return;
  const unbound = keys.filter(key => parseLooseJson(af(['endpoint', 'get', String(map[key])]).stdout)?.data?.serverId === '');
  if (!unbound.length) return;
  const ps = spawnCli(['project', 'settings', 'get', '--project', PROJECT]);
  const psJson = parseLooseJson(ps.stdout);
  const servers = psJson?.data?.servers;
  if (ps.status !== 0 || !psJson?.success || !Array.isArray(servers)) { console.log('无法确认服务列表，跳过服务绑定'); return; }
  const target = (servers.find((s) => s && s.id === 'default') || servers[0] || {}).id;
  if (!target) { console.log('endpoint serverId 绑定跳过：项目没有可用的服务定义'); return; }
  const bindFile = path.join(SYNC_DIR, 'server-bind.json');
  writeJson(bindFile, { serverId: String(target) });
  if (!validPayload('endpoint-update', bindFile)) { console.log('服务绑定跳过（schema 校验失败）'); return; }
  let ok = 0, fail = 0;
  for (const key of unbound) {
    const r = af(['endpoint', 'update', String(map[key]), '--file', bindFile]);
    const j = parseLooseJson(r.stdout);
    if (r.status === 0 && j?.success) ok++; else { fail++; console.log(`  ! 绑定服务失败 ${key} (id=${map[key]})`); }
  }
  console.log(`已为 ${ok}/${unbound.length} 个接口绑定服务 "${target}"（修复运行时 baseUrl 为空的问题）${fail ? `，失败 ${fail} 个需手动处理` : ''}`);
}

/* ================= drift：云端导出、快照、审计 ================= */

/** 目标项目名（确认摘要四值之一；失败回退 projectId） */
let cachedProjectName = null;
function projectName() {
  if (cachedProjectName) return cachedProjectName;
  const r = af(['project', 'get', PROJECT]);
  const j = parseLooseJson(r.stdout);
  cachedProjectName = j?.data?.name || `#${PROJECT}`;
  return cachedProjectName;
}

/**
 * 导出云端全量 OpenAPI。模块定位：import 按 info.title 落到同名模块，而 export 默认只导「默认模块」——
 * 从 project settings 的非 default server.moduleId 找到目标模块再导。
 */
function exportCloudSpec() {
  const ps = spawnCli(['project', 'settings', 'get', '--project', PROJECT]);
  const psJson = parseLooseJson(ps.stdout);
  if (ps.status !== 0 || !psJson?.success || !Array.isArray(psJson.data?.servers)) throw new Error('无法核对项目模块');
  const modules = new Set(psJson.data.servers.filter(server => server?.moduleId != null && server.id !== 'default').map(server => String(server.moduleId)));
  if (modules.size > 1 && !config.apifox.moduleId) throw new Error('项目有多个模块，请先核对 config.apifox.moduleId');
  const moduleId = String(config.apifox.moduleId || [...modules][0] || '');
  const args = ['export', '--format', 'openapi', '--oas-version', '3.0'];
  if (moduleId) args.push('--module-id', moduleId);
  fs.mkdirSync(SYNC_DIR, { recursive: true });
  const file = path.join(SYNC_DIR, `export-${process.pid}-${Date.now()}.json`);
  try {
    const result = af([...args, '--output', file]);
    if (result.status !== 0 || !fs.existsSync(file) || parseLooseJson(result.stdout)?.success === false) throw new Error('apifox export 失败，请核对权限和模块');
    const doc = readJson(file);
    if (!doc?.openapi || !doc.paths || typeof doc.paths !== 'object' || Array.isArray(doc.paths)) throw new Error('无效的 OpenAPI 导出');
    return { spec: doc, source: { exportedAt: nowIso(), moduleId: moduleId || null } };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** 同步成功后立即记录云端快照（基线 = 云端导出，绝不是 spec） */
function recordCloudSnapshot(map, written, removed = []) {
  const { spec, source } = exportCloudSpec();
  const hashes = hashesOf(operationsOf(spec));
  for (const key of written) {
    if (!map[key] || !hashes[key]) throw new Error(`导入回读缺少 ${key}，未推进基线`);
  }
  for (const { key } of removed) {
    if (map[key] || hashes[key]) throw new Error(`删除回读仍有 ${key}，未推进基线`);
  }
  writeJson(SPEC_MAP, map);
  writeJson(CLOUD_SNAPSHOT_FILE, spec);
  writeJson(CLOUD_HASH_FILE, hashes);
  return { source, hashes };
}

function auditSource(source, snapshot) {
  const describe = info => `${info?.exportedAt || '时间未知'}（模块 ${info ? info.moduleId || '默认' : '未知'}）`;
  return `云端导出 ${describe(source)} | 基线 sync/cloud-snapshot.openapi.json ${describe(snapshot)}`;
}

function loadCloudSnapshotSpec() {
  if (!fs.existsSync(CLOUD_SNAPSHOT_FILE)) return null;
  return readJson(CLOUD_SNAPSHOT_FILE);
}

/**
 * drift 审计：导出云端全量，与快照/规范化期望三方比对。
 */
function driftAudit(deltaKeys, candidateSpec, baseline, state) {
  const snapshot = loadCloudSnapshotSpec();
  const snapHashes = snapshot && hashesOf(operationsOf(snapshot));
  const managed = operationsOf(baseline);
  if (snapHashes) for (const key of Object.keys(snapHashes)) if (!managed.has(key)) delete snapHashes[key];
  const { spec: cloudSpec, source } = exportCloudSpec();
  const cloudOps = operationsOf(cloudSpec);
  const cloudHashes = hashesOf(cloudOps);
  const expectedHashes = hashesOf(operationsOf(candidateSpec));
  const audit = { source, snapshot: state.cloudSnapshot || null, cloudHashes, snapHashes, details: [] };
  audit.cloudOnly = Object.keys(cloudHashes).filter(key => !managed.has(key) && !(key in expectedHashes)).sort();
  if (!snapHashes) {
    audit.classification = null;
    audit.aborts = [];
    return audit;
  }
  const forceSet = FORCE_ALL ? new Set(deltaKeys) : FORCE_KEYS;
  const pending = new Set(state.pendingDrift || []);
  const before = operationsOf(snapshot);
  for (const key of managed.keys()) {
    if (cloudHashes[key] !== snapHashes[key]) {
      const changes = cloudOps.has(key) ? diffText(before.get(key), cloudOps.get(key)) : ['云端已删除'];
      audit.details.push(`- ${key}: ${changes.join('；')}`);
    }
  }
  audit.classification = classifyDelta({ deltaKeys, cloudHashes, snapHashes, expectedHashes, forceKeys: forceSet, pending });
  audit.aborts = abortReasons({ classification: audit.classification, deltaKeys, snapHashes, cloudHashes });
  if (audit.aborts.length) audit.cloudDigest = hashStable(cloudSpec.paths);
  return audit;
}

/** delta 内各状态的中文说明（报告用） */
const STATE_LABEL = {
  clean: '未被改动，正常写入',
  'already-written': '上次导入已生效（中断重跑），跳过重复写入',
  'no-op-suspected': 'no-op-suspected：三方规范化相同，跳过；检查重排、剥离字段或 spec 非确定性示例/时间戳/随机 ID',
  drift: '人工修改过 → 跳过',
  'conflict-create': '与人工创建的同路径接口冲突 → 跳过',
  'conflict-resurrect': '已被人工删除，导入会复活它 → 跳过',
  new: '全新接口，正常写入',
};

function classificationReport(classification) {
  const lines = [];
  for (const c of classification) {
    if (c.state === 'clean' || c.state === 'new') continue;
    lines.push(`- ${c.key}  ${c.forced ? `--force-drift 放行：${c.forceType}` : STATE_LABEL[c.diagnostic || c.state]}`);
  }
  return lines;
}

/** drift 报告落盘（change-plan 之外独立一份，便于 --drift-check 与确认前审阅） */
function writeDriftReport(audit) {
  const L = ['# Drift 审计报告', '', `- ${auditSource(audit.source, audit.snapshot)}`, `- 目标：${projectName()} #${PROJECT}（分支：${BRANCH || 'main'}）`];
  L.push(`- 云端接口数：${Object.keys(audit.cloudHashes).length} | 快照接口数：${audit.snapHashes ? Object.keys(audit.snapHashes).length : '无快照（首次）'}`);
  L.push('');
  if (!audit.classification) {
    L.push('无快照基线，拒绝增量写入。');
  } else {
    const skipped = classificationReport(audit.classification);
    L.push(`## delta 内分类（${audit.classification.length} 个）`, '');
    L.push(skipped.length ? skipped.join('\n') : '- 全部 clean/new，无 drift。');
    L.push('');
    if (audit.details.length) L.push('## 云端变化（含 delta 外）', ...audit.details, '');
    if (audit.aborts.length) { L.push('## 中止条件触发', ''); audit.aborts.forEach((a) => L.push(`- ⚠ ${a}`)); L.push('核对本轮 sync/change-plan.md 后再执行。', ''); }
    if (audit.cloudOnly.length) { L.push(`## 仅云端存在（${audit.cloudOnly.length} 个，只报告不处理）`, '', audit.cloudOnly.map((k) => `- ${k}`).join('\n'), ''); }
    const missing = Object.keys(audit.snapHashes).filter((k) => !(k in audit.cloudHashes));
    if (missing.length) { L.push(`## 快照有而云端无（${missing.length} 个，疑似人工删除或写错目标）`, '', missing.map((k) => `- ${k}`).join('\n'), ''); }
  }
  writeText(DRIFT_REPORT_FILE, L.join('\n') + '\n');
  return L;
}

/* ================= Git 信息 ================= */
function git(args) {
  const r = spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
function getGitInfo(lastAnchoredCommit) {
  const inside = git(['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out !== 'true') return { isRepo: false, head: null, short: null, headDate: null, headSubject: null, commits: [], changedFiles: [], dirtyFiles: [], error: inside.err || null };
  const head = git(['rev-parse', 'HEAD']).out || null;
  const short = git(['rev-parse', '--short', 'HEAD']).out || null;
  const showRaw = git(['show', '-s', '--format=%aI%x09%s', 'HEAD']).out;
  const tab = showRaw.indexOf('\t');
  const headDate = tab >= 0 ? showRaw.slice(0, tab) : null;
  const headSubject = tab >= 0 ? showRaw.slice(tab + 1) : showRaw;
  const dirtyFiles = git(['status', '--porcelain']).out.split('\n').filter(Boolean);
  let commits = [], changedFiles = [], logError = null;
  if (lastAnchoredCommit && head && head !== lastAnchoredCommit) {
    const log = git(['log', '--format=%h%x09%aI%x09%s', `${lastAnchoredCommit}..HEAD`]);
    if (log.ok) commits = log.out.split('\n').filter(Boolean).map((line) => { const [hash, date, ...rest] = line.split('\t'); return { hash, date, subject: rest.join('\t') }; });
    else { logError = log.err || '无法解析上次同步提交..HEAD 范围'; commits = [{ hash: short, date: headDate, subject: `${headSubject}（无法与上次记录提交比对）` }]; }
    const df = git(['diff', '--name-only', `${lastAnchoredCommit}..HEAD`]);
    if (df.ok) changedFiles = df.out.split('\n').filter(Boolean);
  }
  return { isRepo: true, head, short, headDate, headSubject, commits, changedFiles, dirtyFiles, anchored: !!lastAnchoredCommit, logError };
}

/* ================= 状态 / 基线 ================= */
function saveBaselineAndState({ state, spec, gitInfo, mode, counts, at }) {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const text = JSON.stringify(spec, null, 2) + '\n';
  writeText(BASELINE_FILE, text);
  const tag = (gitInfo.isRepo && gitInfo.head ? gitInfo.head.slice(0, 7) : 'nogit') + '-' + at.replace(/[:.]/g, '-');
  writeText(path.join(SNAPSHOT_DIR, `openapi-${tag}.json`), text);
  const commit = gitInfo.isRepo ? gitInfo.head : null;
  const commitShort = gitInfo.isRepo ? gitInfo.short : null;
  const subject = gitInfo.isRepo ? gitInfo.headSubject : null;
  const next = {
    ...state,
    version: 1,
    projectId: PROJECT,
    branch: BRANCH,
    sourceRoot: SOURCE_ROOT,
    firstSync: state.firstSync || { at, commit, commitShort, subject },
    lastSync: { at, commit, commitShort, subject },
    lastSyncCommit: commit,
    baselineOpenapi: 'sync/baseline.openapi.json',
    history: [...(state.history || []), { at, mode, commit, counts }],
  };
  if (mode === 'full') next.firstSync = { at, commit, commitShort, subject };
  writeJson(STATE_FILE, next);
  return next;
}

/* ================= 分析计划 ================= */
function buildPlan(state, candidate) {
  if (!fs.existsSync(BASELINE_FILE)) die('已有同步状态但缺少基线 sync/baseline.openapi.json；请检查 sync 目录是否完整');
  const baseline = readJson(BASELINE_FILE);
  const gitInfo = getGitInfo(state.lastSyncCommit || null);
  const diff = diffOpenApi(baseline, candidate);

  /* drift 审计（有接口变化才导出云端全量；确认摘要四值也由这里提供） */
  let drift = null;
  if (diff.hasChanges) {
    const deltaKeys = [...diff.added, ...diff.modified].map((c) => c.key);
    try {
      drift = driftAudit(deltaKeys, candidate, baseline, state);
      if (drift.aborts.length) {
        const removed = diff.removed.filter(item => item.key in drift.cloudHashes);
        const ids = removed.length ? endpointMap() : {};
        drift.deletions = removed.map(({ key }) => {
          if (!ids[key]) throw new Error(`无法定位待删除接口 ${key}`);
          return { key, id: ids[key] };
        });
      }
    } catch (e) {
      drift = { error: String(e.message || e) };
    }
  }

  const testsFile = path.join(WS, 'tests/design.json');
  const tests = fs.existsSync(testsFile) ? readJson(testsFile) : null;
  const impactedTests = [];
  for (const tc of tests?.testCases || []) if (diff.changedKeys.includes(tc.operation)) impactedTests.push({ id: tc.id, name: tc.name, operation: tc.operation, category: tc.category });

  const impactedScenarios = scenarioFiles(WS).map(file => {
    const scenario = readJson(path.join(WS, file));
    const ops = [...new Set((scenario.steps || []).map((s) => s.operation))];
    const hits = ops.filter((k) => diff.changedKeys.includes(k));
    return { file, name: scenario.name, stepCount: (scenario.steps || []).length, touched: hits.length > 0, hitKeys: hits };
  });

  const plan = {
    generatedAt: nowIso(),
    projectId: PROJECT, branch: BRANCH,
    target: { projectName: projectName(), cloudCount: drift ? Object.keys(drift.cloudHashes || {}).length : null, snapCount: drift && drift.snapHashes ? Object.keys(drift.snapHashes).length : (fs.existsSync(CLOUD_HASH_FILE) ? Object.keys(readJson(CLOUD_HASH_FILE)).length : 0) },
    sourceRoot: SOURCE_ROOT, repoRoot: REPO_ROOT,
    firstSync: state.firstSync || null, lastSync: state.lastSync || null,
    git: gitInfo, diff, drift, impactedTests, impactedScenarios,
    impactedScenario: impactedScenarios.find(item => item.file === 'scenarios/design.json') ?? null,
  };
  if (drift?.aborts?.length) {
    plan.inputs = {
      config: hashStable(config), spec: hashStable(candidate), baseline: hashStable(baseline),
      pending: state.pendingDrift || [], force: FORCE_ALL ? 'all' : [...FORCE_KEYS].sort(),
    };
  }
  return plan;
}

function planDigest(plan) {
  const copy = JSON.parse(JSON.stringify(plan));
  delete copy.drift.confirmation;
  return hashStable(copy);
}

function savePlan(plan) {
  writeJson(PLAN_JSON, plan);
  writeText(PLAN_MD, planToMarkdown(plan));
  if (plan.drift && !plan.drift.error) writeDriftReport(plan.drift);
}

function prepareRisk(plan) {
  if (riskArg === undefined) {
    if (plan.drift?.aborts?.length) {
      plan.roundId = randomUUID();
      plan.drift.confirmation = planDigest(plan).slice(0, 8);
    }
    savePlan(plan);
    return;
  }
  const saved = readJson(PLAN_JSON, null);
  if (!plan.drift?.aborts?.length || !saved?.roundId || saved.drift?.confirmation !== riskArg || planDigest(saved).slice(0, 8) !== riskArg) {
    die('风险确认值无效或计划已失效，请重新 --plan-only');
  }
  const current = { ...plan, roundId: saved.roundId, generatedAt: saved.generatedAt,
    drift: { ...plan.drift, source: { ...plan.drift.source, exportedAt: saved.drift.source.exportedAt } } };
  if (planDigest(current) !== planDigest(saved)) {
    die('本轮计划或云端内容已变化，拒绝写入，请重新 --plan-only');
  }
}

function planToMarkdown(plan) {
  const { git, diff } = plan;
  const L = [];
  L.push('# 接口变更分析（待确认）');
  L.push('');
  L.push(`- 生成时间：${plan.generatedAt}`);
  L.push(`- Apifox 项目：${plan.projectId}（分支：${plan.branch || 'main'}）`);
  if (plan.target) {
    L.push(`- **目标核对**：项目「${plan.target.projectName}」，分支 \`${plan.branch || 'main'}\`，云端接口数 **${plan.target.cloudCount ?? '—'}**，快照接口数 **${plan.target.snapCount ?? '—'}**（云端数倍于快照 = 目标可能不对，请核对后再确认）`);
  }
  L.push(`- 首次同步：${plan.firstSync?.at || '—'}${plan.firstSync?.commitShort ? '，提交 `' + plan.firstSync.commitShort + '`' : ''}`);
  L.push(`- 上次同步：${plan.lastSync?.at || '—'}${plan.lastSync?.commitShort ? '，提交 `' + plan.lastSync.commitShort + '`' : ''}`);
  L.push(''); L.push('## 一、Git 情况'); L.push('');
  if (!git.isRepo) L.push('- 源码目录不是 Git 仓库，无法通过提交记录判断变更。');
  else {
    L.push(`- 当前 HEAD：\`${git.short}\`　${git.headSubject}（${git.headDate}）`);
    if (git.commits.length) {
      L.push(`- 自上次同步以来新提交 **${git.commits.length}** 个：`);
      for (const c of git.commits) L.push(`  - \`${c.hash}\` ${c.date} ${c.subject}`);
      if (git.changedFiles.length) L.push(`- 变更文件（${git.changedFiles.length} 个）：${git.changedFiles.slice(0, 12).map((f) => '`' + f + '`').join('、')}${git.changedFiles.length > 12 ? ' …' : ''}`);
    } else L.push('- 自上次记录提交以来没有新的提交。');
    if (git.dirtyFiles.length) L.push(`- ⚠ 工作区有 ${git.dirtyFiles.length} 个未提交改动（只根据当前文件生成文档，是否算接口变更需确认）。`);
  }
  L.push(''); L.push('## 二、接口变化'); L.push('');
  if (!diff.hasChanges) L.push('未检测到接口定义变化（路径、参数、请求体、响应结构、摘要/示例均无差异）。');
  else {
    L.push(`合计：新增 **${diff.counts.added}**，修改 **${diff.counts.modified}**，删除 **${diff.counts.removed}**；破坏性变更 **${diff.counts.breaking}**，兼容变更 **${diff.counts.compatible}**。`);
    L.push('');
    if (diff.added.length) { L.push('### 新增接口（兼容）'); for (const a of diff.added) L.push(`- \`${a.key}\`　${a.summary}`); L.push(''); }
    if (diff.removed.length) { L.push('### 删除接口（破坏性）'); for (const r of diff.removed) L.push(`- \`${r.key}\`　${r.summary}`); L.push(''); }
    if (diff.modified.length) {
      L.push('### 修改接口');
      for (const m of diff.modified) {
        L.push(`- **\`${m.key}\`** ${m.summary} — ${m.breaking ? '**含破坏性变更**' : '兼容变更'}`);
        for (const c of m.changes) L.push(`  - [${c.severity}] [${c.area}] ${c.text}`);
      }
      L.push('');
    }
  }
  L.push(''); L.push('## 三、Drift 审计（云端现状 vs 快照 vs 本次期望）'); L.push('');
  const drift = plan.drift;
  if (!drift) L.push('- 本次没有接口变化，未做 drift 审计。');
  else if (drift.error) L.push(`- ⚠ drift 审计失败：${drift.error}（继续写入前请人工核对云端状态）`);
  else {
    L.push(`- ${auditSource(drift.source, drift.snapshot)}`);
    if (!drift.classification) L.push('- 无快照基线：拒绝增量写入。');
    else {
      const skipped = classificationReport(drift.classification);
      L.push(skipped.length ? `跳过与显式放行：\n${skipped.join('\n')}` : '- delta 内全部 clean/new，无 drift。');
      L.push('');
      if (drift.aborts.length) { L.push(`**⚠ 中止条件触发**：\n${drift.aborts.map((a) => '- ' + a).join('\n')}`); }
      if (drift.cloudOnly.length) L.push(`- 仅云端存在 ${drift.cloudOnly.length} 个（只报告，不处理）：${drift.cloudOnly.slice(0, 8).map((k) => '`' + k + '`').join('、')}${drift.cloudOnly.length > 8 ? ' …' : ''}`);
      const missing = Object.keys(drift.snapHashes).filter((k) => !(k in drift.cloudHashes));
      if (missing.length) L.push(`- 快照有而云端无 ${missing.length} 个（疑似人工删除或写错目标）：${missing.slice(0, 8).map((k) => '`' + k + '`').join('、')}${missing.length > 8 ? ' …' : ''}`);
    }
    L.push('');
    L.push('- 明细见 `sync/drift-report.md`。');
  }
  L.push(''); L.push('## 四、影响的已有用例与场景'); L.push('');
  if (plan.impactedTests.length) {
    L.push(`单接口用例（共 ${plan.impactedTests.length} 条涉及变更接口）：`);
    for (const t of plan.impactedTests) L.push(`- \`${t.id}\` [${t.category}] \`${t.operation}\` ${t.name}`);
  } else L.push('- 单接口用例：没有用例涉及本次变更接口。');
  for (const s of plan.impactedScenarios) {
    L.push(`- 多步场景「${s.name}」（${s.stepCount} 步）：${s.touched ? '**涉及变更接口** ' + s.hitKeys.map((k) => '`' + k + '`').join('、') + '，需要复查步骤参数/提取器' : '不涉及本次变更接口'}`);
  }
  L.push(''); L.push('## 五、确认方式'); L.push('');
  L.push('- 交互式：`node <skill>/scripts/sync-apifox.mjs .apifox-agent`，看完摘要后输入 `y`；');
  L.push('- 非交互（已审阅本报告）：加 `--yes`；');
  L.push('- 无新提交/无 Git 但确认改过接口：加 `--assume-changed --yes`（只看分析用 `--assume-changed --plan-only`）；');
  L.push('- 只分析不写入：`--plan-only`。');
  L.push('');
  if (drift?.confirmation) L.push(`--confirm-risk=${drift.confirmation}`);
  return L.join('\n');
}

function printPlanSummary(plan) {
  const { git, diff } = plan;
  console.log(`目标核对：${plan.target.projectName} #${PROJECT} 分支 ${plan.branch || 'main'} | 云端接口数 ${plan.target.cloudCount ?? '未查'} | 快照接口数 ${plan.target.snapCount}`);
  console.log(git.isRepo ? `HEAD ${git.short} 新提交 ${git.commits.length} 未提交 ${git.dirtyFiles.length}` : '非 Git 工作树');
  console.log(`接口变化：新增 ${diff.counts.added} / 修改 ${diff.counts.modified} / 删除 ${diff.counts.removed}（破坏性 ${diff.counts.breaking}，兼容 ${diff.counts.compatible}）`);
  for (const added of diff.added.slice(0, 4)) console.log(`  + ${added.key}  [兼容]`);
  for (const removed of diff.removed.slice(0, 4)) console.log(`  - ${removed.key}  [破坏性]`);
  for (const modified of diff.modified.slice(0, 4)) {
    const areas = [...new Set(modified.changes.map(change => change.area))].join('、');
    console.log(`  ~ ${modified.key}  [${modified.breaking ? '含破坏性变更' : '兼容'}] ${areas}`);
  }
  const drift = plan.drift;
  if (drift) {
    if (drift.error) console.log(`  ⚠ drift 审计失败：${drift.error}`);
    else if (!drift.classification) console.log('  drift：无快照基线，拒绝增量写入');
    else {
      const skipped = classificationReport(drift.classification);
      if (skipped.length) {
        const diagnostics = drift.classification.filter(item => item.diagnostic === 'no-op-suspected').length;
        console.log(`  跳过与放行 ${skipped.length}${diagnostics ? `，no-op-suspected ${diagnostics}` : ''}（sync/drift-report.md）：`);
        skipped.slice(0, 6).forEach(line => console.log('    ' + line));
      }
      else console.log('  drift：delta 内全部 clean/new');
      drift.aborts.forEach((a) => console.log(`  ⚠ ${a}`));
      if (drift.cloudOnly.length) console.log(`  仅云端存在 ${drift.cloudOnly.length} 个（只报告不处理）`);
    }
  }
  if (plan.impactedTests.length) console.log(`受影响单接口用例：${plan.impactedTests.length} 条（${plan.impactedTests.slice(0, 6).map((t) => t.id).join('、')}${plan.impactedTests.length > 6 ? ' …' : ''}）`);
  if (plan.impactedScenarios.length) console.log(`多步场景：${plan.impactedScenarios.filter(item => item.touched).length}/${plan.impactedScenarios.length} 个涉及变更接口`);
  console.log(`${PLAN_ONLY ? '--plan-only 未写入 | ' : ''}sync/change-plan.md`);
  if (drift?.confirmation) console.log(`--confirm-risk=${drift.confirmation}`);
}

/* ================= 首次全量导入 ================= */
async function firstRun() {
  if (!fs.existsSync(SPEC_FILE)) die('缺少 spec/openapi.json，请先按 skill 流程生成 OpenAPI（node <skill>/scripts/build-openapi.mjs .apifox-agent）');
  const spec = readJson(SPEC_FILE);
  const ops = Object.values(spec.paths || {}).reduce((n, item) => n + Object.keys(item || {}).length, 0);
  /* 确认摘要四值：目标项目名 / 分支 / 云端接口数 / 快照接口数 */
  let cloudCount = null;
  if (!PLAN_ONLY) {
    cloudCount = Object.keys(endpointMap()).length;
  }
  console.log(`没有同步状态 sync/sync-state.json → 判定【首次同步：全量导入】`);
  console.log(`  目标核对：项目「${PLAN_ONLY ? '#' + PROJECT : projectName()}」 分支 ${BRANCH || 'main'} | 云端接口数 ${cloudCount ?? '离线未查'} | 快照接口数 0（首次无）`);
  console.log(`  项目 ${PROJECT}${BRANCH ? '（分支 ' + BRANCH + '）' : ''}，OpenAPI 操作数 ${ops}`);
  if (PLAN_ONLY) { console.log('（--plan-only：只预览首次同步计划，未写入 Apifox，未写状态）'); process.exit(0); }
  if (!YES) {
    const ans = await ask(`确认把 ${ops} 个接口全量导入 Apifox 项目 ${PROJECT}${BRANCH ? ' 分支 ' + BRANCH : ''} 吗？`);
    if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --yes`);
    if (!ans) { console.log('已取消，未写入 Apifox。'); process.exit(0); }
  }
  const r = af(['import', '--format', 'openapi', '--file', SPEC_FILE, '--module-import-mode', 'match-name', '--overwrite-mode', 'overwrite']);
  const j = parseLooseJson(r.stdout);
  if (r.status !== 0 || j?.success !== true) die('全量导入失败: ' + (j?.error?.code || '返回异常'));
  console.log('导入成功:', j.agentHints?.summary || 'ok');
  syncEnvironment();
  const map = endpointMap();
  const written = [...operationsOf(spec).keys()];
  bindEndpointServers(map, written);
  /* 首次成功后立刻记录云端快照（此后 drift 检测才有基线） */
  let snapshot;
  try {
    snapshot = recordCloudSnapshot(map, written);
    console.log(`云端快照已记录（${Object.keys(snapshot.hashes).length} 个接口 hash）`);
  } catch (e) {
    die(`导入已执行，云端快照记录失败：${e.message || e}；请人工核对后再同步`);
  }
  const gitInfo = getGitInfo(null);
  const at = nowIso();
  const next = saveBaselineAndState({ state: { history: [], cloudSnapshot: snapshot.source }, spec, gitInfo, mode: 'full', at, counts: { added: Object.keys(map).length, modified: 0, removed: 0, breaking: 0 } });
  console.log('\n首次同步完成（全量）：');
  console.log(`  firstSync.at     = ${next.firstSync.at}`);
  console.log(`  firstSync.commit = ${next.firstSync.commit || 'N/A（非 Git 仓库）'}${next.firstSync.commitShort ? ` (${next.firstSync.commitShort}) ${next.firstSync.subject}` : ''}`);
  console.log(`  baseline         = sync/baseline.openapi.json`);
  console.log(`  云端快照          = sync/cloud-snapshot.openapi.json + cloud-hash.json（drift 基线）`);
  console.log(`  endpoint map     = spec/endpoint-map.json（${Object.keys(map).length} 个接口）`);
  console.log('以后每次同步会先对比基线，确认后只做增量更新。');
}

/* ================= 增量写入 ================= */
async function applyDelta({ state, plan, candidate }) {
  const { diff, git } = plan;
  const changed = [...diff.added, ...diff.modified];

  /* ---- drift 门：审计失败拒绝写入（fail closed），中止条件需确认 ---- */
  const drift = plan.drift;
  if (drift && drift.error) die('drift 审计失败，拒绝写入：' + drift.error + '（排查 export 权限/网络后重试；不相信盲写）');
  const classification = drift?.classification;
  if (!classification) die('缺少云端快照，拒绝盲写。请先恢复上次同步后的 cloud-snapshot.openapi.json');
  const removals = [];
  for (const { key } of diff.removed) {
    if (!(key in drift.cloudHashes)) continue;
    const touched = drift.cloudHashes[key] !== drift.snapHashes[key] || state.pendingDrift?.includes(key);
    if (!confirmedDeletes.has(key)) {
      const answer = await ask(`${key}${touched ? ' 已被人工修改或存在冲突' : ''}，确认删除吗？`);
      if (answer === null) needConfirmExit(`逐条确认${touched ? '人工修改过的' : ''}删除：--confirm-delete="${key}"`);
      if (!answer) return;
    }
    removals.push({ key, touched });
  }
  const deletionMap = removals.length ? endpointMap() : {};
  for (const { key } of removals) if (!deletionMap[key]) die(`无法定位 ${key} 的当前 ID，未执行删除`);
  if (drift.aborts.length) {
    if (!riskArg || drift.deletions.some(item => item.id !== deletionMap[item.key])) die('风险未确认或待删除 ID 已变，请重新 --plan-only');
    prepareRisk(plan);
    savePlan(plan);
  }

  /* ---- 选择式写入集：只导 clean / new / --force-drift 放行 ---- */
  const includeKeys = classification.filter(item => item.state === 'clean' || item.state === 'new' || item.forced).map(item => item.key);
  if (FORCE_KEYS.size) {
    const deltaSet = new Set(changed.map(item => item.key));
    const unused = [...FORCE_KEYS].filter(key => !deltaSet.has(key));
    if (unused.length) console.log(`不在本次 delta 的 --force-drift 已忽略：${unused.slice(0, 6).join('、')}`);
  }

  if (includeKeys.length) {
    const delta = { openapi: candidate.openapi, info: candidate.info, servers: candidate.servers, tags: candidate.tags, paths: {}, components: candidate.components };
    for (const key of includeKeys) {
      const [method, ...rest] = key.split(' ');
      const p = rest.join(' ');
      delta.paths[p] = delta.paths[p] || {};
      delta.paths[p][method.toLowerCase()] = candidate.paths[p][method.toLowerCase()];
    }
    const deltaFile = path.join(SYNC_DIR, 'openapi-delta.json');
    writeJson(deltaFile, delta);
    console.log(`\n[增量导入] ${includeKeys.length}/${changed.length} 个接口（clean/new/放行）：${includeKeys.slice(0, 6).join('、')}`);
    const r = af(['import', '--format', 'openapi', '--file', deltaFile, '--module-import-mode', 'match-name', '--overwrite-mode', 'overwrite']);
    const j = parseLooseJson(r.stdout);
    if (r.status !== 0 || j?.success !== true) throw new Error('增量导入失败: ' + (j?.error?.code || '返回异常'));
    console.log('  → ' + (j.agentHints?.summary || '导入成功'));
  } else {
    console.log(`\n[增量导入] 0/${changed.length}：delta 接口全部为 already-written/drift/冲突，无需写入（云端保持现状）`);
  }

  /* ---- 删除：被手改过的逐条确认 ---- */
  if (removals.length) {
    for (const { key, touched } of removals) {
      const id = deletionMap[key];
      if (touched) console.log(`  ⚠ ${key}：人工修改过仍被确认删除`);
      const r = af(['endpoint', 'delete', String(id)]);
      const j = parseLooseJson(r.stdout);
      if (r.status !== 0 || j?.success !== true) throw new Error(`删除接口 ${key} (id=${id}) 失败: ` + (j?.error?.code || '返回异常'));
      console.log(`  → 已删除接口 ${key} (id=${id})`);
    }
  }

  // 每次增量写入后也校准一次环境 baseUrls（首次同步时若失败/模块变化，可在后续同步自动补齐）
  if (includeKeys.length) syncEnvironment();
  const map = endpointMap();
  bindEndpointServers(map, includeKeys);
  const { hashes, source } = recordCloudSnapshot(map, includeKeys, removals);
  console.log(`云端快照已刷新（${Object.keys(hashes).length} 个接口 hash）`);
  const expectedHashesNow = hashesOf(operationsOf(candidate));
  const skippedKeys = classification.filter((c) => ['drift', 'conflict-create', 'conflict-resurrect'].includes(c.state) && !c.forced).map((c) => c.key);
  const pendingDrift = Object.keys(expectedHashesNow).filter(key => hashes[key] !== expectedHashesNow[key]);
  const at = nowIso();
  const next = saveBaselineAndState({
    state: { ...state, pendingDrift, cloudSnapshot: source }, spec: candidate, gitInfo: git, mode: 'incremental', at,
    counts: { added: diff.counts.added, modified: diff.counts.modified, removed: diff.counts.removed, breaking: diff.counts.breaking },
  });
  console.log(`\n✅ 增量同步完成：新增 ${diff.counts.added} / 修改 ${diff.counts.modified} / 删除 ${diff.counts.removed}（实际写入 ${includeKeys.length} 个）`);
  console.log(`   基线已更新（sync/baseline.openapi.json），lastSyncCommit = ${next.lastSyncCommit ? next.lastSyncCommit.slice(0, 7) : 'N/A'}，lastSync = ${at}`);
  console.log(`   Apifox 当前接口总数：${Object.keys(map).length}`);
  if (skippedKeys.length) {
    console.log(`   ⚠ ${skippedKeys.length} 个接口因人工修改/冲突未写入，详见 drift-report.md`);
    console.log('     收敛方式：认可人工版 → 把源码改成一致，下次同步自动判 already-written；要恢复我方版本 → 让该接口重新进入 delta 后 --force-drift 放行');
  }
  if (pendingDrift.length && !skippedKeys.length) console.log(`   ⚠ ${pendingDrift.length} 个 drift 待处理（--drift-check 查看）`);
  if (plan.impactedTests.length) console.log(`   ⚠ 有 ${plan.impactedTests.length} 条单接口用例涉及变更接口，请复查/更新测试用例`);
  if (plan.impactedScenarios.some(item => item.touched)) console.log('   多步场景涉及变更接口，请按变更报告复查步骤参数与提取器');
}

function loadSyncState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  let state;
  try {
    state = readJson(STATE_FILE);
  } catch (e) {
    die(`同步状态文件损坏：${e.message}。请修复或从备份恢复 ${relWs(STATE_FILE)}；脚本不会把它当作首次同步自动覆盖。`);
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    die(`同步状态文件格式非法：${relWs(STATE_FILE)} 不是 JSON 对象；请修复或从备份恢复。`);
  }
  return state;
}

async function main() {
  if (!fs.existsSync(WS)) die(`工作区不存在：${WS}`);
  const state = loadSyncState();
  if (!state && riskArg) die('首次同步不能使用旧风险确认值');
  if (!state && DRIFT_CHECK) die('没有同步状态，无法审计；未写入');
  if (!state) { await firstRun(); return; }
  if (String(state.projectId) !== String(PROJECT) || (state.branch || null) !== (BRANCH || null)) {
    die(`sync/sync-state.json 属于 projectId=${state.projectId} branch=${state.branch || 'main'}，与当前 config（${PROJECT} / ${BRANCH || 'main'}）不一致。换项目/分支请使用新的工作区，或先归档 sync/ 目录后重来。`);
  }

  /* ---- 独立审计模式：只报告，零写入 ---- */
  if (DRIFT_CHECK) {
    if (!fs.existsSync(SPEC_FILE)) die('缺少 spec/openapi.json（审计需要与最新文档比对）');
    if (!fs.existsSync(CLOUD_HASH_FILE)) die('没有云端快照 sync/cloud-hash.json——先完成一次同步让快照落地（首跑前的人工修改不可追溯）');
    const snapSpec = loadCloudSnapshotSpec();
    if (!snapSpec) die('快照缺失，无法审计');
    const snapOps = operationsOf(snapSpec);
    const snapHashes = hashesOf(snapOps);
    const { spec: cloudSpec, source } = exportCloudSpec();
    const cloudOps = operationsOf(cloudSpec);
    const cloudHashes = hashesOf(cloudOps);
    const specHashes = hashesOf(operationsOf(readJson(SPEC_FILE)));
    const snapKeys = Object.keys(snapHashes);
    const drifted = snapKeys.filter((k) => cloudHashes[k] !== undefined && cloudHashes[k] !== snapHashes[k]);
    const missing = snapKeys.filter((k) => cloudHashes[k] === undefined);
    const cloudOnly = Object.keys(cloudHashes).filter((k) => !(k in specHashes));
    const specOnly = Object.keys(specHashes).filter((k) => !(k in cloudHashes) && !(k in snapHashes));
    const L = ['# Drift 全量审计（--drift-check，只报告不写入）', '',
      `- 目标核对：项目「${projectName()}」 #${PROJECT} 分支 ${BRANCH || 'main'} | 云端接口数 ${Object.keys(cloudHashes).length} | 快照接口数 ${snapKeys.length}`,
      `- ${auditSource(source, state.cloudSnapshot)}`];
    L.push('', `## 已漂移（人工修改，${drifted.length} 个）`, drifted.length ? drifted.map((k) => `- ${k}`).join('\n') : '- 无', '');
    if (drifted.length && snapSpec) {
      L.push('### 字段级差异（规范形态）', '');
      for (const k of drifted) {
        const d = diffText(snapOps.get(k), cloudOps.get(k));
        L.push(`- ${k}`, ...d.slice(0, 5).map((x) => `    ${x}`), d.length > 5 ? `    … 共 ${d.length} 处` : '');
      }
      L.push('');
    }
    L.push(`## 快照有而云端无（疑似人工删除，${missing.length} 个）`, missing.length ? missing.map((k) => `- ${k}`).join('\n') : '- 无', '');
    L.push(`## 仅云端存在（不在我们的文档里，${cloudOnly.length} 个，只报告）`, cloudOnly.length ? cloudOnly.map((k) => `- ${k}`).join('\n') : '- 无', '');
    L.push(`## 仅 spec 存在（云端与快照都没有，${specOnly.length} 个 → 尚未同步或待导入）`, specOnly.length ? specOnly.map((k) => `- ${k}`).join('\n') : '- 无', '');
    const pending = state.pendingDrift || [];
    if (pending.length) L.push(`## 历史待处理 drift（${pending.length} 个，上次同步跳过且尚未收敛）`, pending.map((k) => `- ${k}`).join('\n'), '', '收敛方式：认可人工版 → 把源码改成一致（下次自动收敛）；要恢复我方版本 → 让该接口重新进入 delta 后 --force-drift 放行。', '');
    L.push('', '剥离清单内的修改不可检出（见 references/incremental-sync.md 盲区说明）。');
    writeText(DRIFT_REPORT_FILE, L.join('\n') + '\n');
    console.log(L[2], '\n' + L[3]);
    console.log(`已漂移 ${drifted.length} | 快照有而云端无 ${missing.length} | 仅云端存在 ${cloudOnly.length} | 仅 spec ${specOnly.length} | 待处理 ${pending.length}`);
    for (const key of drifted.slice(0, 3)) {
      const first = diffText(snapOps.get(key), cloudOps.get(key))[0] || '';
      console.log(`${key}: ${first.slice(0, 160)}`);
    }
    console.log('--drift-check 只审计不写入 | sync/drift-report.md');
    return;
  }

  if (!fs.existsSync(SPEC_FILE)) die('缺少最新 spec/openapi.json，请先运行 build-openapi 生成文档');
  const candidate = readJson(SPEC_FILE);
  const plan = buildPlan(state, candidate);
  prepareRisk(plan);
  if (PLAN_ONLY || plan.drift?.confirmation) {
    printPlanSummary(plan);
    if (!PLAN_ONLY) process.exitCode = 2;
    return;
  }
  const gitInfo = plan.git;
  let userSaidChanged = null;

  if (!gitInfo.isRepo) {
    console.log('源码目录不是 Git 仓库，无法自动识别提交变化。');
    if (ASSUME_CHANGED) userSaidChanged = true;
    else {
      const ans = await ask('最近是否改动过接口（需要同步到 Apifox）？');
      if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --assume-changed --plan-only   # 只看差异；确认应用：加 --yes`);
      userSaidChanged = ans;
    }
  } else if (gitInfo.commits.length === 0) {
    console.log(`自上次同步提交 ${String(state.lastSyncCommit || 'N/A').slice(0, 7)} 以来没有新的 Git 提交${gitInfo.dirtyFiles.length ? `；工作区有 ${gitInfo.dirtyFiles.length} 个未提交改动` : ''}。`);
    if (ASSUME_CHANGED) userSaidChanged = true;
    else {
      const ans = await ask('无法自动判断接口是否变更：最近是否改过接口（需要同步）？');
      if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --assume-changed --plan-only   # 只看差异；确认应用：加 --yes`);
      userSaidChanged = ans;
    }
  }
  if ((!gitInfo.isRepo || gitInfo.commits.length === 0) && userSaidChanged === false) {
    console.log('已确认没有接口变更，本次不同步。');
    return;
  }
  if (!gitInfo.isRepo && !plan.diff.hasChanges) {
    printPlanSummary(plan);
    console.log('扫描结果：未发现接口定义变化，无需同步，状态不变。');
    return;
  }
  printPlanSummary(plan);

  if (!plan.diff.hasChanges) {
    if (gitInfo.isRepo && gitInfo.commits.length > 0) {
      let advance;
      if (YES) advance = true;
      else {
        const ans = await ask(`未检测到接口定义变化。是否把同步进度推进到最新提交 ${gitInfo.short}（只更新状态，不改文档）？`);
        if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --yes`);
        advance = ans;
      }
      if (advance) {
        const at = nowIso();
        saveBaselineAndState({ state, spec: candidate, gitInfo, mode: 'state-only', at, counts: { added: 0, modified: 0, removed: 0, breaking: 0 } });
        console.log(`已推进同步进度到 ${gitInfo.short}（${at}），接口文档未改动。`);
      } else console.log('已取消，未改状态。');
    } else console.log('未发现接口定义变化，无需同步。');
    return;
  }

  let confirmed;
  if (YES) confirmed = true;
  else {
    const ans = await ask('确认按上面的变更【增量更新】Apifox 接口文档吗？');
    if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --yes${(!gitInfo.isRepo || gitInfo.commits.length === 0) ? ' --assume-changed' : ''}`);
    confirmed = ans;
  }
  if (!confirmed) { console.log('已取消，未改 Apifox 与同步状态。'); return; }
  try { await applyDelta({ state, plan, candidate }); }
  catch (e) {
    console.error('\n❌ 增量同步失败：' + (e.message || e));
    console.log('状态与基线未更新（仍保持上次同步点），可修复后重跑。');
    process.exitCode = 1;
  }
}

await main();
