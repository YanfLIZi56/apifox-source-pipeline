#!/usr/bin/env node
/**
 * 通用 Apifox 接口文档同步门禁（无任何项目硬编码，全部来自 .apifox-agent/config.json）
 *
 * 流程：
 *   1. 首次（sync/sync-state.json 不存在）：确认后全量导入 spec/openapi.json；记录 firstSync（时间 + 源码 Git 提交），
 *      保存基线 sync/baseline.openapi.json 与快照。--plan-only 时只打印首次计划，不写入。
 *   2. 之后：对比基线与最新 spec/openapi.json（契约 diff），并查看源码仓库 Git 提交：
 *      - 有新提交：列出提交与接口变化；询问确认后【增量】：
 *          · 只把 added+modified 的接口拼成 delta OpenAPI 导入（--overwrite-mode overwrite，不删未涉及接口）
 *          · removed 的接口按 endpointId 调 `apifox endpoint delete`
 *          · 更新 endpoint-map / 基线 / sync-state
 *      - 无新提交，或源码目录不是 Git 仓库：询问用户"最近是否改过接口"；答否则不动，答是则分析并再次确认
 *   3. 任何写入都要确认：交互终端 y/N；非交互环境必须显式 --yes（无新提交/无 Git 时先加 --assume-changed 回答"有改动"）。
 *
 * 用法：
 *   node sync-apifox.mjs [.apifox-agent] [--plan-only] [--yes] [--assume-changed]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';
import { parseArgs, readJson, writeJson, writeText, parseLooseJson } from './lib/common.mjs';
import { diffOpenApi } from './openapi-diff.mjs';

const { workspace: WS, flags } = parseArgs(process.argv.slice(2));
const PLAN_ONLY = flags.has('plan-only') || flags.has('plan');
const YES = flags.has('yes') || flags.has('confirm') || flags.has('-y');
const ASSUME_CHANGED = flags.has('assume-changed');
const CLI = process.env.APIFOX_CLI || 'apifox';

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
    sourceRoot: SOURCE_ROOT, repoRoot: REPO_ROOT,
    firstSync: state.firstSync || null, lastSync: state.lastSync || null,
    git: gitInfo, diff, impactedTests, impactedScenario,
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
  L.push(''); L.push('## 三、影响的已有用例与场景'); L.push('');
  if (plan.impactedTests.length) {
    L.push(`单接口用例（共 ${plan.impactedTests.length} 条涉及变更接口）：`);
    for (const t of plan.impactedTests) L.push(`- \`${t.id}\` [${t.category}] \`${t.operation}\` ${t.name}`);
  } else L.push('- 单接口用例：没有用例涉及本次变更接口。');
  if (plan.impactedScenario) {
    const s = plan.impactedScenario;
    L.push(`- 多步场景「${s.name}」（${s.stepCount} 步）：${s.touched ? '**涉及变更接口** ' + s.hitKeys.map((k) => '`' + k + '`').join('、') + '，需要复查步骤参数/提取器' : '不涉及本次变更接口'}`);
  }
  L.push(''); L.push('## 四、确认方式'); L.push('');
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
  console.log(`没有同步状态 sync/sync-state.json → 判定【首次同步：全量导入】`);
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
  const gitInfo = getGitInfo(null);
  const at = nowIso();
  const next = saveBaselineAndState({ state: { history: [] }, spec, gitInfo, mode: 'full', at, counts: { added: Object.keys(map).length, modified: 0, removed: 0, breaking: 0 } });
  console.log('\n首次同步完成（全量）：');
  console.log(`  firstSync.at     = ${next.firstSync.at}`);
  console.log(`  firstSync.commit = ${next.firstSync.commit || 'N/A（非 Git 仓库）'}${next.firstSync.commitShort ? ` (${next.firstSync.commitShort}) ${next.firstSync.subject}` : ''}`);
  console.log(`  baseline         = sync/baseline.openapi.json`);
  console.log(`  endpoint map     = spec/endpoint-map.json（${Object.keys(map).length} 个接口）`);
  console.log('以后每次同步会先对比基线，确认后只做增量更新。');
}

/* ================= 增量写入 ================= */
function applyDelta({ state, plan, candidate }) {
  const { diff, git } = plan;
  const changed = [...diff.added, ...diff.modified];
  if (changed.length) {
    const delta = { openapi: candidate.openapi, info: candidate.info, servers: candidate.servers, tags: candidate.tags, paths: {}, components: candidate.components };
    for (const { key } of changed) {
      const [method, ...rest] = key.split(' ');
      const p = rest.join(' ');
      delta.paths[p] = delta.paths[p] || {};
      delta.paths[p][method.toLowerCase()] = candidate.paths[p][method.toLowerCase()];
    }
    const deltaFile = path.join(SYNC_DIR, 'openapi-delta.json');
    writeJson(deltaFile, delta);
    console.log(`\n[增量导入] ${changed.length} 个接口：${changed.map((c) => c.key).join('、')}`);
    const r = af(['import', '--format', 'openapi', '--file', deltaFile, '--module-import-mode', 'match-name', '--overwrite-mode', 'overwrite']);
    const j = parseLooseJson(r.stdout);
    if (!j?.success) throw new Error('增量导入失败: ' + (j?.error?.message || r.stdout?.slice(0, 500) || r.stderr || ''));
    console.log('  → ' + (j.agentHints?.summary || '导入成功'));
  } else console.log('\n[增量导入] 没有新增/修改的接口，跳过 OpenAPI 导入');

  if (diff.removed.length) {
    let map = readJson(SPEC_MAP, {});
    for (const { key } of diff.removed) {
      let id = map[key];
      if (!id) { map = refreshEndpointMap(); id = map[key]; }
      if (!id) { console.log(`  ! 删除 ${key}：Apifox 中找不到对应接口，跳过`); continue; }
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
  const at = nowIso();
  const next = saveBaselineAndState({
    state, spec: candidate, gitInfo: git, mode: 'incremental', at,
    counts: { added: diff.counts.added, modified: diff.counts.modified, removed: diff.counts.removed, breaking: diff.counts.breaking },
  });
  console.log(`\n✅ 增量同步完成：新增 ${diff.counts.added} / 修改 ${diff.counts.modified} / 删除 ${diff.counts.removed}`);
  console.log(`   基线已更新（sync/baseline.openapi.json），lastSyncCommit = ${next.lastSyncCommit ? next.lastSyncCommit.slice(0, 7) : 'N/A'}，lastSync = ${at}`);
  console.log(`   Apifox 当前接口总数：${Object.keys(map).length}`);
  if (plan.impactedTests.length) console.log(`   ⚠ 有 ${plan.impactedTests.length} 条单接口用例涉及变更接口，请复查/更新测试用例`);
  if (plan.impactedScenario?.touched) console.log('   ⚠ 多步场景涉及变更接口，请复查步骤参数与提取器（scenarios/design.json）');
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
  try { applyDelta({ state, plan, candidate: readJson(SPEC_FILE) }); }
  catch (e) {
    console.error('\n❌ 增量同步失败：' + (e.message || e));
    console.log('状态与基线未更新（仍保持上次同步点），可修复后重跑。');
    process.exitCode = 1;
  }
}

await main();
