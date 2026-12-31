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
import readline from 'node:readline/promises';
import { parseArgs, readJson, writeJson, writeText, parseLooseJson } from './lib/common.mjs';
import { diffOpenApi } from './openapi-diff.mjs';
import { operationsOf, hashesOf, hashStable, classifyDelta, abortReasons, diffText, FORCE_TYPE } from './lib/drift.mjs';

const { workspace: WS, flags } = parseArgs(process.argv.slice(2));
const PLAN_ONLY = flags.has('plan-only') || flags.has('plan');
const YES = flags.has('yes') || flags.has('confirm') || flags.has('-y');
const ASSUME_CHANGED = flags.has('assume-changed');
const DRIFT_CHECK = flags.has('drift-check');
const CLI = process.env.APIFOX_CLI || 'apifox';

/* --force-drift <key...|all>：手动解析（可多值；支持 "POST /orders" 加引号或拆开传；无值 + 无 --all = 参数错误） */
const FORCE_KEYS = new Set();
let FORCE_ALL = false;
{
  const idx = process.argv.indexOf('--force-drift');
  if (idx >= 0) {
    const rest = process.argv.slice(idx + 1);
    const raw = [];
    for (const a of rest) {
      if (a === '--all' || a === 'all') { FORCE_ALL = true; continue; }
      if (a.startsWith('--')) break;
      raw.push(a);
    }
    // 合并被 shell 拆开的 "METHOD path" 形式
    for (let i = 0; i < raw.length; i++) {
      if (/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/i.test(raw[i]) && raw[i + 1] && raw[i + 1].startsWith('/')) {
        FORCE_KEYS.add(`${raw[i].toUpperCase()} ${raw[i + 1]}`);
        i++;
      } else if (raw[i]) FORCE_KEYS.add(raw[i]);
    }
    if (!FORCE_KEYS.size && !FORCE_ALL) die('--force-drift 需要至少一个 operationKey（如 "POST /orders"，建议加引号），或 --all 显式全量强制');
  }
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
const REPO_ROOT = path.resolve(PROJECT_ROOT, config.project?.repoRoot || config.project?.sourceRoot || '.');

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

function quoteCmdArg(value) {
  const v = String(value);
  if (v === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(v)) return v;
  return '"' + v.replace(/"/g, '""') + '"';
}

/**
 * 跨平台调用 Apifox CLI。
 * - APIFOX_CLI 指向 .js/.mjs/.cjs 时用当前 node 执行（便于离线测试/自定义包装）。
 * - Windows 上 apifox 通常是 npm 的 .cmd/.ps1 shim，spawnSync('apifox') 会 ENOENT；
 *   统一经 cmd.exe /d /s /c 并逐个参数加引号（兼容带空格/中文的路径）。
 */
function spawnCli(args) {
  const opts = { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 };
  if (/\.(mjs|cjs|js)$/i.test(CLI) && fs.existsSync(CLI)) {
    return spawnSync(process.execPath, [CLI, ...args], opts);
  }
  if (process.platform === 'win32') {
    const line = [CLI, ...args].map(quoteCmdArg).join(' ');
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true });
  }
  return spawnSync(CLI, args, opts);
}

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
function syncEnvironment() {
  if (!ENV_ID || !BASE_URL) return;
  const ps = spawnCli(['project', 'settings', 'get', '--project', PROJECT]);
  const psJson = parseLooseJson(ps.stdout);
  const servers = psJson?.data?.servers || [];
  const baseUrls = { default: BASE_URL };
  for (const sv of servers) {
    if (sv.id) baseUrls[String(sv.id)] = BASE_URL;
    if (sv.moduleId) baseUrls[String(sv.moduleId)] = BASE_URL;
  }
  const envFile = path.join(SYNC_DIR, 'environment-update.json');
  writeJson(envFile, { baseUrl: BASE_URL, baseUrls });
  const val = spawnCli(['cli-schema', 'validate', 'environment-update', '--file', envFile]);
  if (val.status !== 0 || /"valid"\s*:\s*false/.test(val.stdout || '')) { console.log('环境 baseUrls 同步跳过（schema 校验失败）'); return; }
  const upd = af(['environment', 'update', ENV_ID, '--file', envFile]);
  const uj = parseLooseJson(upd.stdout);
  if (uj?.success) console.log(`已同步环境 ${ENV_ID} 的 baseUrls: ${JSON.stringify(baseUrls)}`);
  else console.log('环境 baseUrls 同步失败（不影响接口导入）:', (uj?.error?.message || upd.stdout || '').slice(0, 200));
}

function refreshEndpointMap() {
  // 不传分页参数：CLI 默认全量返回；只传 --page-size 500 时只会返回第 1 页（>500 接口会被截断）
  const r = af(['endpoint', 'list']);
  const j = parseLooseJson(r.stdout);
  if (!j?.success) throw new Error('拉取 Apifox 接口列表失败: ' + (j?.error?.message || r.stdout?.slice(0, 300) || r.stderr || ''));
  const list = Array.isArray(j.data) ? j.data : (Array.isArray(j.data?.items) ? j.data.items : []);
  const map = {};
  for (const ep of list) {
    if (!ep || !ep.method || !ep.path) continue;
    map[`${ep.method.toUpperCase()} ${ep.path}`] = ep.id;
  }
  writeJson(SPEC_MAP, map);
  return map;
}

/* ================= endpoint serverId 绑定（导入后 serverId 为空 → 运行时 baseUrl 解析为 http:///path） =================
 * OpenAPI 导入可能让 endpoint 的 serverId 为空串，Apifox 运行器解析不到环境 baseUrl（表现为请求地址 http:///path）。
 * 探测一个接口：serverId 已非空则跳过（零额外成本）；为空串才批量绑定项目默认服务（机械 fixup，无判断）。 */
function bindEndpointServers(map) {
  const keys = Object.keys(map || {});
  if (!keys.length) return;
  const g = af(['endpoint', 'get', String(map[keys[0]])]);
  const gj = parseLooseJson(g.stdout);
  const serverId = gj?.data?.serverId;
  if (serverId === undefined || String(serverId) !== '') return; // 已绑定（或 CLI 不返回该字段）
  const ps = spawnCli(['project', 'settings', 'get', '--project', PROJECT]);
  const psJson = parseLooseJson(ps.stdout);
  const servers = psJson?.data?.servers || [];
  const target = (servers.find((s) => s && s.id === 'default') || servers[0] || {}).id;
  if (!target) { console.log('endpoint serverId 绑定跳过：项目没有可用的服务定义'); return; }
  const bindFile = path.join(SYNC_DIR, 'server-bind.json');
  writeJson(bindFile, { serverId: String(target) });
  let ok = 0, fail = 0;
  for (const key of keys) {
    const r = af(['endpoint', 'update', String(map[key]), '--file', bindFile]);
    const j = parseLooseJson(r.stdout);
    if (j?.success) ok++; else { fail++; console.log(`  ! 绑定服务失败 ${key} (id=${map[key]})`); }
  }
  console.log(`已为 ${ok}/${keys.length} 个接口绑定服务 "${target}"（修复运行时 baseUrl 为空的问题）${fail ? `，失败 ${fail} 个需手动处理` : ''}`);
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
function exportCloudSpec(outFile) {
  let moduleId = null;
  const ps = spawnCli(['project', 'settings', 'get', '--project', PROJECT]);
  const psJson = parseLooseJson(ps.stdout);
  for (const sv of psJson?.data?.servers || []) {
    if (sv && sv.moduleId != null && String(sv.id) !== 'default') { moduleId = String(sv.moduleId); break; }
  }
  const args = ['export', '--format', 'openapi', '--oas-version', '3.0'];
  if (moduleId) args.push('--module-id', moduleId);
  args.push('--output', outFile);
  const r = af(args);
  if (!fs.existsSync(outFile)) {
    throw new Error('apifox export 未产出导出文件: ' + String(r.stdout || r.stderr || '').slice(0, 300));
  }
  return readJson(outFile);
}

/** 同步成功后立即记录云端快照（基线 = 云端导出，绝不是 spec） */
function recordCloudSnapshot() {
  const spec = exportCloudSpec(CLOUD_SNAPSHOT_FILE);
  const hashes = hashesOf(operationsOf(spec));
  writeJson(CLOUD_HASH_FILE, hashes);
  return { spec, hashes };
}

function loadCloudHashes() {
  if (!fs.existsSync(CLOUD_HASH_FILE)) return null;
  return readJson(CLOUD_HASH_FILE);
}
function loadCloudSnapshotSpec() {
  if (!fs.existsSync(CLOUD_SNAPSHOT_FILE)) return null;
  return readJson(CLOUD_SNAPSHOT_FILE);
}

/**
 * drift 审计：导出云端全量，与快照/规范化期望三方比对。
 * 返回 { cloudSpec, cloudOps, cloudHashes, snapHashes, classification, aborts, cloudOnly, specKeys, missingCount }。
 * 无快照（首次）时 classification = null（只记录不检测）。
 */
function driftAudit(deltaKeys, candidateSpec, { snapHashes = loadCloudHashes() } = {}) {
  const cloudSpec = exportCloudSpec(path.join(SYNC_DIR, 'cloud-export-now.json'));
  const cloudOps = operationsOf(cloudSpec);
  const cloudHashes = hashesOf(cloudOps);
  const specKeys = [...operationsOf(candidateSpec).keys()];
  const audit = { cloudSpec, cloudOps, cloudHashes, snapHashes: snapHashes || null, specKeys };
  audit.cloudOnly = Object.keys(cloudHashes).filter((k) => !specKeys.includes(k));
  if (!snapHashes) {
    audit.classification = null;
    audit.aborts = [];
    return audit;
  }
  const forceSet = FORCE_ALL ? new Set(deltaKeys) : FORCE_KEYS;
  audit.classification = classifyDelta({ deltaKeys, cloudHashes, snapHashes, expectedHashes: hashesOf(operationsOf(candidateSpec)), forceKeys: forceSet });
  audit.aborts = abortReasons({ classification: audit.classification, deltaKeys, snapHashes, cloudHashes });
  return audit;
}

/** delta 内各状态的中文说明（报告用） */
const STATE_LABEL = {
  clean: '未被改动，正常写入',
  'already-written': '上次导入已生效（中断重跑），跳过重复写入',
  drift: '人工修改过 → 跳过',
  'conflict-create': '与人工创建的同路径接口冲突 → 跳过',
  'conflict-resurrect': '已被人工删除，导入会复活它 → 跳过',
  new: '全新接口，正常写入',
};

function classificationReport(classification) {
  const lines = [];
  for (const c of classification) {
    if (c.state === 'clean' || c.state === 'new') continue;
    const forcedNote = c.forced ? `（--force-drift 放行：${c.forceType}）` : '';
    lines.push(`- ${c.key}  ${STATE_LABEL[c.state]}${forcedNote}`);
  }
  return lines;
}

/** drift 报告落盘（change-plan 之外独立一份，便于 --drift-check 与确认前审阅） */
function writeDriftReport(audit, deltaKeys) {
  const L = ['# Drift 审计报告', '', `- 生成时间：${nowIso()}`, `- 目标：${projectName()}（分支：${BRANCH || 'main'}）`];
  L.push(`- 云端接口数：${Object.keys(audit.cloudHashes).length} | 快照接口数：${audit.snapHashes ? Object.keys(audit.snapHashes).length : '无快照（首次）'}`);
  L.push('');
  if (!audit.classification) {
    L.push('无快照基线，本次只记录快照、不做 drift 检测（功能上线前的手工修改不可追溯，见 incremental-sync.md 已知局限）。');
  } else {
    const skipped = classificationReport(audit.classification);
    L.push(`## delta 内分类（${deltaKeys.length} 个）`, '');
    L.push(skipped.length ? skipped.join('\n') : '- 全部 clean/new，无 drift。');
    L.push('');
    if (audit.aborts.length) { L.push('## 中止条件触发', ''); audit.aborts.forEach((a) => L.push(`- ⚠ ${a}`)); L.push(''); }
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
function buildPlan(state) {
  if (!fs.existsSync(BASELINE_FILE)) die('已有同步状态但缺少基线 sync/baseline.openapi.json；请检查 sync 目录是否完整');
  if (!fs.existsSync(SPEC_FILE)) die('缺少最新 spec/openapi.json，请先运行 build-openapi 生成文档');
  const baseline = readJson(BASELINE_FILE);
  const candidate = readJson(SPEC_FILE);
  const gitInfo = getGitInfo(state.lastSyncCommit || null);
  const diff = diffOpenApi(baseline, candidate);

  /* drift 审计（有接口变化才导出云端全量；确认摘要四值也由这里提供） */
  let drift = null;
  if (diff.hasChanges) {
    const deltaKeys = [...diff.added, ...diff.modified].map((c) => c.key);
    try {
      drift = driftAudit(deltaKeys, candidate);
      writeDriftReport(drift, deltaKeys);
    } catch (e) {
      drift = { error: String(e.message || e) };
    }
  }

  const testsFile = path.join(WS, 'tests/design.json');
  const tests = fs.existsSync(testsFile) ? readJson(testsFile) : null;
  const impactedTests = [];
  for (const tc of tests?.testCases || []) if (diff.changedKeys.includes(tc.operation)) impactedTests.push({ id: tc.id, name: tc.name, operation: tc.operation, category: tc.category });

  const scenarioFile = path.join(WS, 'scenarios/design.json');
  const scenario = fs.existsSync(scenarioFile) ? readJson(scenarioFile) : null;
  let impactedScenario = null;
  if (scenario) {
    const ops = [...new Set((scenario.steps || []).map((s) => s.operation))];
    const hits = ops.filter((k) => diff.changedKeys.includes(k));
    impactedScenario = { name: scenario.name, stepCount: (scenario.steps || []).length, touched: hits.length > 0, hitKeys: hits };
  }

  const plan = {
    generatedAt: nowIso(),
    projectId: PROJECT, branch: BRANCH,
    target: { projectName: projectName(), cloudCount: drift ? Object.keys(drift.cloudHashes || {}).length : null, snapCount: drift && drift.snapHashes ? Object.keys(drift.snapHashes).length : (fs.existsSync(CLOUD_HASH_FILE) ? Object.keys(readJson(CLOUD_HASH_FILE)).length : 0) },
    sourceRoot: SOURCE_ROOT, repoRoot: REPO_ROOT,
    firstSync: state.firstSync || null, lastSync: state.lastSync || null,
    git: gitInfo, diff, drift, impactedTests, impactedScenario,
  };
  writeJson(PLAN_JSON, plan);
  writeText(PLAN_MD, planToMarkdown(plan));
  return plan;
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
  if (!drift) L.push('- 本次没有接口变化，未做 drift 审计（写入前会在 applyDelta 重新审计）。');
  else if (drift.error) L.push(`- ⚠ drift 审计失败：${drift.error}（继续写入前请人工核对云端状态）`);
  else {
    if (!drift.classification) L.push('- 无快照基线：本次只记录快照、不做 drift 检测（功能上线前的手工修改不可追溯）。');
    else {
      const skipped = classificationReport(drift.classification);
      L.push(skipped.length ? `以下 delta 接口**不会写入**（人工修改/冲突，除非 --force-drift 放行）：\n${skipped.join('\n')}` : '- delta 内全部 clean/new，无 drift。');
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
  if (plan.impactedScenario) {
    const s = plan.impactedScenario;
    L.push(`- 多步场景「${s.name}」（${s.stepCount} 步）：${s.touched ? '**涉及变更接口** ' + s.hitKeys.map((k) => '`' + k + '`').join('、') + '，需要复查步骤参数/提取器' : '不涉及本次变更接口'}`);
  }
  L.push(''); L.push('## 五、确认方式'); L.push('');
  L.push('- 交互式：`node <skill>/scripts/sync-apifox.mjs .apifox-agent`，看完摘要后输入 `y`；');
  L.push('- 非交互（已审阅本报告）：加 `--yes`；');
  L.push('- 无新提交/无 Git 但确认改过接口：加 `--assume-changed --yes`（只看分析用 `--assume-changed --plan-only`）；');
  L.push('- 只分析不写入：`--plan-only`。');
  L.push('');
  return L.join('\n');
}

function printPlanSummary(plan) {
  const { git, diff } = plan;
  console.log('\n================ 接口变更分析 ================');
  if (plan.target) console.log(`目标核对：项目「${plan.target.projectName}」分支 ${plan.branch || 'main'} | 云端接口数 ${plan.target.cloudCount ?? '—'} | 快照接口数 ${plan.target.snapCount ?? '—'}（云端数倍于快照 = 目标可能不对）`);
  if (git.isRepo) {
    console.log(`源码仓库 HEAD: ${git.short} ${git.headSubject} (${git.headDate})`);
    if (git.commits.length) for (const c of git.commits) console.log(`  新提交 ${c.hash} ${c.date} ${c.subject}`);
    else console.log('  自上次同步以来没有新的 Git 提交');
    if (git.dirtyFiles.length) console.log(`  ⚠ 工作区未提交改动 ${git.dirtyFiles.length} 个`);
  } else console.log('源码目录不是 Git 仓库，无法自动检测提交');
  console.log(`接口变化：新增 ${diff.counts.added} / 修改 ${diff.counts.modified} / 删除 ${diff.counts.removed}（破坏性 ${diff.counts.breaking}，兼容 ${diff.counts.compatible}）`);
  for (const a of diff.added) console.log(`  + ${a.key}  ${a.summary}  [兼容]`);
  for (const r of diff.removed) console.log(`  - ${r.key}  ${r.summary}  [破坏性]`);
  for (const m of diff.modified) {
    console.log(`  ~ ${m.key}  ${m.summary}  [${m.breaking ? '含破坏性变更' : '兼容'}]`);
    for (const c of m.changes.slice(0, 4)) console.log(`      - [${c.severity}] ${c.text}`);
    if (m.changes.length > 4) console.log(`      … 还有 ${m.changes.length - 4} 条，见 sync/change-plan.md`);
  }
  const drift = plan.drift;
  if (drift) {
    if (drift.error) console.log(`  ⚠ drift 审计失败：${drift.error}`);
    else if (!drift.classification) console.log('  drift：无快照基线，本次只记录快照不检测');
    else {
      const skipped = classificationReport(drift.classification);
      if (skipped.length) { console.log(`  drift 跳过 ${skipped.length} 个接口（人工修改/冲突，明细 sync/drift-report.md）：`); skipped.slice(0, 6).forEach((s) => console.log('    ' + s)); if (skipped.length > 6) console.log(`    … 其余见 drift-report.md`); }
      else console.log('  drift：delta 内全部 clean/new');
      drift.aborts.forEach((a) => console.log(`  ⚠ ${a}`));
      if (drift.cloudOnly.length) console.log(`  仅云端存在 ${drift.cloudOnly.length} 个（只报告不处理）`);
    }
  }
  if (plan.impactedTests.length) console.log(`受影响单接口用例：${plan.impactedTests.length} 条（${plan.impactedTests.slice(0, 6).map((t) => t.id).join('、')}${plan.impactedTests.length > 6 ? ' …' : ''}）`);
  if (plan.impactedScenario) console.log(`多步场景「${plan.impactedScenario.name}」：${plan.impactedScenario.touched ? '涉及变更接口（' + plan.impactedScenario.hitKeys.join('、') + '）' : '不涉及变更接口'}`);
  console.log('详细报告：sync/change-plan.md');
  console.log('=============================================\n');
}

/* ================= 首次全量导入 ================= */
async function firstRun() {
  if (!fs.existsSync(SPEC_FILE)) die('缺少 spec/openapi.json，请先按 skill 流程生成 OpenAPI（node <skill>/scripts/build-openapi.mjs .apifox-agent）');
  const spec = readJson(SPEC_FILE);
  const ops = Object.values(spec.paths || {}).reduce((n, item) => n + Object.keys(item || {}).length, 0);
  /* 确认摘要四值：目标项目名 / 分支 / 云端接口数 / 快照接口数 */
  let cloudCount = null;
  const preList = af(['endpoint', 'list']);
  const preJson = parseLooseJson(preList.stdout);
  if (preJson?.success) cloudCount = (Array.isArray(preJson.data) ? preJson.data : (preJson.data?.items || [])).length;
  console.log(`没有同步状态 sync/sync-state.json → 判定【首次同步：全量导入】`);
  console.log(`  目标核对：项目「${projectName()}」 分支 ${BRANCH || 'main'} | 云端接口数 ${cloudCount ?? '—'} | 快照接口数 0（首次无）`);
  console.log(`  项目 ${PROJECT}${BRANCH ? '（分支 ' + BRANCH + '）' : ''}，OpenAPI 操作数 ${ops}`);
  if (PLAN_ONLY) { console.log('（--plan-only：只预览首次同步计划，未写入 Apifox，未写状态）'); process.exit(0); }
  if (!YES) {
    const ans = await ask(`确认把 ${ops} 个接口全量导入 Apifox 项目 ${PROJECT}${BRANCH ? ' 分支 ' + BRANCH : ''} 吗？`);
    if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --yes`);
    if (!ans) { console.log('已取消，未写入 Apifox。'); process.exit(0); }
  }
  const r = af(['import', '--format', 'openapi', '--file', SPEC_FILE, '--module-import-mode', 'match-name', '--overwrite-mode', 'overwrite']);
  const j = parseLooseJson(r.stdout);
  if (!j?.success) die('全量导入失败: ' + (j?.error?.message || r.stdout?.slice(0, 500) || r.stderr || ''));
  console.log('导入成功:', j.agentHints?.summary || 'ok');
  syncEnvironment();
  const map = refreshEndpointMap();
  bindEndpointServers(map);
  /* 首次成功后立刻记录云端快照（此后 drift 检测才有基线） */
  try {
    recordCloudSnapshot();
    console.log(`云端快照已记录（${Object.keys(readJson(CLOUD_HASH_FILE)).length} 个接口 hash）`);
  } catch (e) {
    console.log(`⚠ 云端快照记录失败：${e.message || e}（首次 drift 检测将无基线，建议重跑一次让快照落地）`);
  }
  const gitInfo = getGitInfo(null);
  const at = nowIso();
  const next = saveBaselineAndState({ state: { history: [] }, spec, gitInfo, mode: 'full', at, counts: { added: Object.keys(map).length, modified: 0, removed: 0, breaking: 0 } });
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
  const classification = drift?.classification || null;
  if (classification && classification.length) {
    if (drift.aborts.length) {
      drift.aborts.forEach((a) => console.log(`⚠ ${a}`));
      if (YES) console.log('  --yes 已确认，继续执行（drift 接口仍会跳过，仅写入 clean/new）');
      else {
        const ans = await ask('中止条件触发，仍要继续本次同步吗（人工修改/冲突接口仍会跳过，仅写入 clean/new）？');
        if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --yes   # 或先核对 --project/--branch 后重试`);
        if (!ans) { console.log('已中止，未写入。请核对目标或使用 --force-drift 放行指定接口。'); process.exit(0); }
      }
    }
  }

  /* ---- 选择式写入集：只导 clean / new / --force-drift 放行 ---- */
  let includeKeys = changed.map((c) => c.key);
  const skippedLines = [];
  if (classification) {
    /* 历史人工版本仍在云端的接口（pendingDrift）：clean 只是“快照吸收了人工版”，不许静默覆盖 */
    const pendingSet = new Set(state.pendingDrift || []);
    for (const c of classification) {
      if (pendingSet.has(c.key) && c.state === 'clean') {
        c.state = 'drift';
        if (FORCE_ALL || FORCE_KEYS.has(c.key)) { c.forced = true; c.forceType = FORCE_TYPE.drift; }
      }
    }
    includeKeys = [];
    for (const c of classification) {
      if (c.state === 'clean' || c.state === 'new') includeKeys.push(c.key);
      else if (c.forced) { includeKeys.push(c.key); skippedLines.push(`  + ${c.key}  --force-drift 放行：${c.forceType}`); }
      else skippedLines.push(`  - ${c.key}  ${STATE_LABEL[c.state]}`);
    }
    if (skippedLines.length) {
      console.log(`\n[drift] ${skippedLines.length} 个接口不写入（明细 sync/drift-report.md）：`);
      skippedLines.forEach((l) => console.log(l));
    }
    if (FORCE_KEYS.size) {
      const deltaSet = new Set(changed.map((c) => c.key));
      const unused = [...FORCE_KEYS].filter((k) => !deltaSet.has(k));
      if (unused.length) console.log(`⚠ --force-drift 中不在本次 delta 的 key 被忽略：${unused.join('、')}（放行需该接口重新进入 delta；历史待处理见 --drift-check）`);
    }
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
    console.log(`\n[增量导入] ${includeKeys.length}/${changed.length} 个接口（clean/new${classification ? '/放行' : ''}）：${includeKeys.join('、')}`);
    const r = af(['import', '--format', 'openapi', '--file', deltaFile, '--module-import-mode', 'match-name', '--overwrite-mode', 'overwrite']);
    const j = parseLooseJson(r.stdout);
    if (!j?.success) throw new Error('增量导入失败: ' + (j?.error?.message || r.stdout?.slice(0, 500) || r.stderr || ''));
    console.log('  → ' + (j.agentHints?.summary || '导入成功'));
  } else {
    console.log(`\n[增量导入] 0/${changed.length}：delta 接口全部为 already-written/drift/冲突，无需写入（云端保持现状）`);
  }

  /* ---- 删除：被手改过的逐条确认 ---- */
  if (diff.removed.length) {
    let map = readJson(SPEC_MAP, {});
    for (const { key } of diff.removed) {
      let id = map[key];
      if (!id) { map = refreshEndpointMap(); id = map[key]; }
      const cloudHash = drift ? drift.cloudHashes[key] : undefined;
      const snapHash = drift?.snapHashes ? drift.snapHashes[key] : undefined;
      const cloudHas = cloudHash !== undefined;
      const humanTouched = cloudHas && snapHash !== undefined && cloudHash !== snapHash;
      if (!cloudHas) { console.log(`  ! 删除 ${key}：云端已不存在（可能已被人工删除），跳过`); continue; }
      if (!id) { console.log(`  ! 删除 ${key}：Apifox 中找不到对应接口，跳过`); continue; }
      if (humanTouched) {
        const go = YES ? true : await ask(`接口 ${key} 在删除前检出人工修改（hash 不一致），确认仍要删除吗？`);
        if (go === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --yes   # 报告中已列出被手改的待删接口`);
        if (!go) { console.log(`  - ${key}：保留（人工修改过的接口不删除）`); continue; }
        console.log(`  ⚠ ${key}：人工修改过仍被确认删除`);
      }
      const r = af(['endpoint', 'delete', String(id)]);
      const j = parseLooseJson(r.stdout);
      if (!j?.success) throw new Error(`删除接口 ${key} (id=${id}) 失败: ` + (j?.error?.message || r.stdout?.slice(0, 300) || r.stderr || ''));
      console.log(`  → 已删除接口 ${key} (id=${id})`);
      delete map[key];
    }
    writeJson(SPEC_MAP, map);
  }

  // 每次增量写入后也校准一次环境 baseUrls（首次同步时若失败/模块变化，可在后续同步自动补齐）
  syncEnvironment();
  const map = refreshEndpointMap();
  bindEndpointServers(map);
  /* 云端快照：基线 = 同步成功后的云端导出（drift 检测的锚点）；失败只警告不回滚（下次 --drift-check 可核对） */
  try {
    recordCloudSnapshot();
    console.log(`云端快照已刷新（${Object.keys(readJson(CLOUD_HASH_FILE)).length} 个接口 hash）`);
  } catch (e) {
    console.log(`⚠ 云端快照刷新失败：${e.message || e}（本次同步状态已推进，但下次 drift 检测无新基线，建议重跑 --drift-check）`);
  }
  /* pendingDrift：本轮被跳过的接口 + 上一轮遗留未收敛的（cloud==期望 或 cloud==快照 视为已收敛） */
  const expectedHashesNow = hashesOf(operationsOf(candidate));
  const skippedKeys = (classification || []).filter((c) => ['drift', 'conflict-create', 'conflict-resurrect'].includes(c.state) && !c.forced).map((c) => c.key);
  const pendingDrift = computePendingDrift({ oldPending: state.pendingDrift || [], skippedKeys, writtenKeys: includeKeys, cloudHashes: drift ? drift.cloudHashes : {}, expectedHashes: expectedHashesNow });
  const at = nowIso();
  const next = saveBaselineAndState({
    state: { ...state, pendingDrift }, spec: candidate, gitInfo: git, mode: 'incremental', at,
    counts: { added: diff.counts.added, modified: diff.counts.modified, removed: diff.counts.removed, breaking: diff.counts.breaking },
  });
  console.log(`\n✅ 增量同步完成：新增 ${diff.counts.added} / 修改 ${diff.counts.modified} / 删除 ${diff.counts.removed}（实际写入 ${includeKeys.length} 个）`);
  console.log(`   基线已更新（sync/baseline.openapi.json），lastSyncCommit = ${next.lastSyncCommit ? next.lastSyncCommit.slice(0, 7) : 'N/A'}，lastSync = ${at}`);
  console.log(`   Apifox 当前接口总数：${Object.keys(map).length}`);
  if (skippedKeys.length) {
    console.log(`   ⚠ ${skippedKeys.length} 个接口因人工修改/冲突未写入，云端保留人工版本：${skippedKeys.join('、')}`);
    console.log('     收敛方式：认可人工版 → 把源码改成一致，下次同步自动判 already-written；要恢复我方版本 → 让该接口重新进入 delta 后 --force-drift 放行');
  }
  if (pendingDrift.length && !skippedKeys.length) console.log(`   ⚠ 仍有 ${pendingDrift.length} 个历史 drift 待处理（--drift-check 查看，--force-drift + 重新进 delta 放行）：${pendingDrift.join('、')}`);
  if (plan.impactedTests.length) console.log(`   ⚠ 有 ${plan.impactedTests.length} 条单接口用例涉及变更接口，请复查/更新测试用例`);
  if (plan.impactedScenario?.touched) console.log('   ⚠ 多步场景涉及变更接口，请复查步骤参数与提取器（scenarios/design.json）');
}

/** 待处理 drift 清单：新跳过的 + 遗留的；本轮已写入（writtenKeys）或 cloud==期望（force 放行 / 源码对齐）视为收敛 */
function computePendingDrift({ oldPending, skippedKeys, writtenKeys, cloudHashes, expectedHashes }) {
  const skippedSet = new Set(skippedKeys);
  const writtenSet = new Set(writtenKeys || []);
  const out = [];
  for (const k of [...new Set([...(oldPending || []), ...skippedKeys])]) {
    if (skippedSet.has(k)) { out.push(k); continue; }
    if (writtenSet.has(k)) continue; // 本轮已写入 → 我方版本已生效
    const hc = cloudHashes[k];
    if (hc === undefined) { out.push(k); continue; } // 云端被删且未在本次 delta 处理 → 仍待处理
    if (hc === expectedHashes[k]) continue; // 我方版本已生效 → 收敛
    out.push(k);
  }
  return out;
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
  if (!state) { await firstRun(); return; }
  if (String(state.projectId) !== String(PROJECT) || (state.branch || null) !== (BRANCH || null)) {
    die(`sync/sync-state.json 属于 projectId=${state.projectId} branch=${state.branch || 'main'}，与当前 config（${PROJECT} / ${BRANCH || 'main'}）不一致。换项目/分支请使用新的工作区，或先归档 sync/ 目录后重来。`);
  }

  /* ---- 独立审计模式：只报告，零写入 ---- */
  if (DRIFT_CHECK) {
    if (!fs.existsSync(SPEC_FILE)) die('缺少 spec/openapi.json（审计需要与最新文档比对）');
    if (!fs.existsSync(CLOUD_HASH_FILE)) die('没有云端快照 sync/cloud-hash.json——先完成一次同步让快照落地（首跑前的人工修改不可追溯）');
    const snapHashes = loadCloudHashes();
    const snapSpec = loadCloudSnapshotSpec();
    const cloudSpec = exportCloudSpec(path.join(SYNC_DIR, 'cloud-export-now.json'));
    const cloudHashes = hashesOf(operationsOf(cloudSpec));
    const specHashes = hashesOf(operationsOf(readJson(SPEC_FILE)));
    const snapKeys = Object.keys(snapHashes);
    const drifted = snapKeys.filter((k) => cloudHashes[k] !== undefined && cloudHashes[k] !== snapHashes[k]);
    const missing = snapKeys.filter((k) => cloudHashes[k] === undefined);
    const cloudOnly = Object.keys(cloudHashes).filter((k) => !(k in specHashes));
    const specOnly = Object.keys(specHashes).filter((k) => !(k in cloudHashes) && !(k in snapHashes));
    const L = ['# Drift 全量审计（--drift-check，只报告不写入）', '',
      `- 目标核对：项目「${projectName()}」 分支 ${BRANCH || 'main'} | 云端接口数 ${Object.keys(cloudHashes).length} | 快照接口数 ${snapKeys.length}`];
    L.push('', `## 已漂移（人工修改，${drifted.length} 个）`, drifted.length ? drifted.map((k) => `- ${k}`).join('\n') : '- 无', '');
    if (drifted.length && snapSpec) {
      L.push('### 字段级差异（规范形态）', '');
      for (const k of drifted) {
        const [m, ...rest] = k.split(' ');
        const snapOp = operationsOf({ paths: { [rest.join(' ')]: { [m.toLowerCase()]: snapSpec.paths?.[rest.join(' ')]?.[m.toLowerCase()] } } }).get(k);
        const cloudOp = operationsOf({ paths: { [rest.join(' ')]: { [m.toLowerCase()]: cloudSpec.paths?.[rest.join(' ')]?.[m.toLowerCase()] } } }).get(k);
        const d = diffText(snapOp, cloudOp);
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
    for (const line of L) console.log(line);
    console.log('\n（--drift-check：只审计不写入，sync 状态与快照均未改动；报告在 sync/drift-report.md）');
    return;
  }

  const plan = buildPlan(state);
  const gitInfo = plan.git;
  let userSaidChanged = null;

  if (!gitInfo.isRepo) {
    console.log('源码目录不是 Git 仓库，无法自动识别提交变化。');
    if (ASSUME_CHANGED) userSaidChanged = true;
    else if (PLAN_ONLY) { printPlanSummary(plan); console.log('（--plan-only：仅分析，不写入）'); return; }
    else {
      const ans = await ask('最近是否改动过接口（需要同步到 Apifox）？');
      if (ans === null) needConfirmExit(`node <skill>/scripts/sync-apifox.mjs ${path.basename(WS)} --assume-changed --plan-only   # 只看差异；确认应用：加 --yes`);
      userSaidChanged = ans;
    }
  } else if (gitInfo.commits.length === 0) {
    console.log(`自上次同步提交 ${String(state.lastSyncCommit || 'N/A').slice(0, 7)} 以来没有新的 Git 提交${gitInfo.dirtyFiles.length ? `；工作区有 ${gitInfo.dirtyFiles.length} 个未提交改动` : ''}。`);
    if (ASSUME_CHANGED) userSaidChanged = true;
    else if (PLAN_ONLY) { printPlanSummary(plan); console.log('（--plan-only：仅分析，不写入）'); return; }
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
  if (PLAN_ONLY) { console.log('（--plan-only：仅分析，不写入 Apifox，不更新状态）'); return; }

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
        saveBaselineAndState({ state, spec: readJson(SPEC_FILE), gitInfo, mode: 'state-only', at, counts: { added: 0, modified: 0, removed: 0, breaking: 0 } });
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
  try { await applyDelta({ state, plan, candidate: readJson(SPEC_FILE) }); }
  catch (e) {
    console.error('\n❌ 增量同步失败：' + (e.message || e));
    console.log('状态与基线未更新（仍保持上次同步点），可修复后重跑。');
    process.exitCode = 1;
  }
}

await main();
