# Incremental Sync · 首次全量 + drift 防护的增量同步（Phase 4）

`scripts/sync-apifox.mjs` 负责：状态、基线、Git 检查、变更分析、**drift 审计**、确认门、增量导入、删除接口。全部由 `.apifox-agent/config.json` 驱动，无项目硬编码。

## 命令

```bash
node <skill>/scripts/sync-apifox.mjs .apifox-agent                    # 交互式：变更时询问 y/N
node <skill>/scripts/sync-apifox.mjs .apifox-agent --plan-only        # 只分析并写 sync/change-plan.md + drift-report.md，不写入
node <skill>/scripts/sync-apifox.mjs .apifox-agent --yes              # 已审阅报告：确认执行
node <skill>/scripts/sync-apifox.mjs .apifox-agent --assume-changed --yes   # 无新提交/无 Git：确认改过接口
node <skill>/scripts/sync-apifox.mjs .apifox-agent --drift-check      # 只审计不写入：drifted / 仅云端 / 快照缺失 / 仅 spec
node <skill>/scripts/sync-apifox.mjs .apifox-agent --yes --force-drift "POST /orders"   # 放行指定接口的人工修改/冲突
```

- 脚本在非交互终端无法询问确认时会退出码 2，提示需要哪些参数；**不要绕过确认直接写云端**。
- 当用户选择 AI 分支写入时，把分支名写入 `config.apifox.branch`（所有命令自动带 `--branch`）。Apifox 拒绝写入（`Automation caller branch required`）时回到用户确认：开启直接编辑权限，或创建 AI 分支（遵守 `apifox-branch` skill，不自动合并）。

## 状态与基线（工作区 `sync/`）

- `sync/sync-state.json`：`firstSync`、`lastSync`、`lastSyncCommit`、`baselineOpenapi`、`history[]`、`pendingDrift[]`（上次同步被跳过且尚未收敛的接口）。
- `sync/baseline.openapi.json`：上次写入的**我方** OpenAPI（spec 侧账本，用于算下次 delta）。
- `sync/cloud-snapshot.openapi.json` + `sync/cloud-hash.json`：上次同步成功后的**云端导出**与规范化 hash（cloud 侧账本，drift 检测的锚点）。两本账分开：baseline 说「我们的文档应该是什么」，cloud-snapshot 说「云端实际是什么」。
- `spec/endpoint-map.json`：`METHOD path -> endpointId`，同步后由 `apifox endpoint list` 刷新。
- 状态文件带 `projectId/branch`；与当前 `config.json` 不一致时脚本报错停止。换项目/分支请用新的工作区，或归档旧 `sync/` 后重来。

## drift 检测（人工修改防护，机制而非口头纪律）

**动机**：用户在 Apifox 网页端手改文档后，若被静默覆盖，信任一次崩塌。旧版只有一条「怀疑不一致先抽查」的口头纪律，现在是确定性机制。

**基线是「同步成功后的云端导出」，绝不是 `spec/openapi.json`**——Apifox import 会改写契约形态（补空壳、注入 `x-apifox-*`、序列化参数 example），拿 spec 当基线会系统性误报。比较永远在**规范化形态**上做精确匹配（`scripts/lib/drift.mjs`），不做模糊容忍；规范化清单由 `tests/roundtrip.mjs` 对真实云端验证，**Apifox CLI 升级后必须重跑 roundtrip**（实验项目 9194083，勿删）。

每次增量前 `apifox export --format openapi` 一次导出云端全量（模块定位：import 按 `info.title` 落同名模块，export 默认只导「默认模块」，脚本用 project settings 的非 default `server.moduleId` 定位）。delta 内每个接口六态分类，**只有 clean/new（及 force 放行）进导入集**：

| 云端 / 快照 / 规范化期望 三方比对 | 动作 |
|---|---|
| 云端 == 快照 | clean → 写入 |
| 云端 == 期望（规范化后） | already-written：上次跑到一半 import 已生效 → 跳过重复写入，只刷新快照 |
| 云端有、快照无 | 冲突：撞人工创建的同路径接口 → 跳过 + 报告 |
| 云端无、快照有 | 冲突：人工删除、导入会复活它 → 跳过 + 报告 |
| 三者都不等 | drift：人工修改过 → 跳过 + 报告 |
| 云端无、快照无 | 真·新增 → 写入 |

**中止判据**（中止 = 打印原因并询问/退出，drift 接口本来就进不了写集）：

1. drift ≥ 3 且 > delta 的 30%，或 > 10 → 疑似写错目标，提示核对 `--project` / `--branch`；
2. 快照中 ≥ 30% 的接口在云端导出不存在 → 同上；
3. ==期望 与 ==快照混现 → 「检测到上次导入可能部分生效」+ 各状态计数（单次 import 全有或全无）。
   `==期望 与 drift 混现` 是「上次已完成 + 人工改过」→ 走按接口跳过，不中止。
4. **仅云端存在** 与 **delta 外 drift** 一律只报告不中止（写集永远不碰它们；前端同事建草稿接口是正常协作）。

**确认摘要四值**（首次与增量都固定打印）：目标项目名 / 分支 / 云端接口数 / 快照接口数。拦截「目标项目是当前项目超集」的错目标——结构阈值拦不住（快照缺失≈0、drift 可能全过），云端数倍于快照一眼可见。

**`--force-drift <operationKey...>`**（或 `--all` 全量）：放行指定接口，报告标明类型（**覆盖人工修改 / 复活人工删除 / 覆盖人工创建**，都是需追溯的显式决定）。**`pendingDrift`**：被跳过的接口记入 sync-state；快照吸收人工版后下轮 delta 里它虽判 clean 也会被强制改判 drift——**不许静默覆盖**，直到用户二选一收敛：认可人工版 → 把源码改成一致（下轮判 already-written 自动收敛）；要恢复我方版本 → 让接口重新进 delta 后 `--force-drift` 放行。`--drift-check` 查看全量现状。

**removed 接口**：云端已不存在 → 跳过删除；被人工修改过 → 逐条确认后才删（--yes 模式留痕打印）。

**规范化剥离清单（= 检测盲区，诚实声明）**：`x-apifox-*`（UI 顺序/字段显隐/接口状态/目录移动）、参数 example 的类型变化、空 description/空 headers（视为缺省）。这些字段的人工修改**检测不到**。已知局限：快照机制只覆盖建立之后的修改，功能首次运行前的手改不可追溯（首跑只记录不检测）。

## 行为

### 首次（无 sync-state）

1. 需要已生成且校验通过的 `spec/openapi.json`。
2. 打印四值确认摘要后（交互 y 或 `--yes`）全量 `apifox import --format openapi`。
3. 同步环境 `baseUrls`（`default` + 每个模块 server 同一 baseUrl）；绑定 endpoint serverId（修复 `http:///path`）。
4. **import 成功后立即记录云端快照**（此后 drift 检测才有基线）。刷新 endpoint-map，保存基线、快照与 `firstSync`。`--plan-only` 只打印计划，不写入、不建状态。

### 之后每次

1. 读 Git（是否仓库、HEAD、自 `lastSyncCommit` 的提交、dirty 状态）。
2. 对比基线与最新 `spec/openapi.json`（`openapi-diff.mjs`）。
3. **有接口变化 → drift 审计**（export → 六态分类 → `sync/drift-report.md`），写变更报告（提交、接口变化、drift、受影响用例/场景）。
4. 分支：Git 有新提交 → 展示分析后确认；无新提交/非 Git → 询问「最近是否改过接口」，答否不动。
5. **确认后的增量写入**：按六态重拼 delta（只含 clean/new/放行），`--overwrite-mode overwrite` 导入，**不传 `--delete-unmatched-resources`**；removed 按上面规则删；刷新 endpoint-map；**导入后重新记录云端快照**；更新基线、`pendingDrift`、`sync-state.json`。失败不更新状态（可修复后重跑；重跑靠 already-written 判定不重复写入）。
6. 检查结果：`apifox endpoint list` 总数与预期一致；提醒受影响用例/场景与未收敛的 pendingDrift。

## 脚本覆盖不了时（Agent 回到真实情况）

- 脚本报错/输出异常/权限或模块匹配不符：先看完整 CLI stdout/stderr、`apifox <cmd> --help`，不要盲改脚本。必要时直接用 `apifox` 命令完成同一动作，再手动更新 `sync/sync-state.json` 与基线（保持字段结构）。
- **drift 审计失败（export 异常等）脚本拒绝写入**（fail closed）：先恢复 export 能力再同步，不相信盲写。
- 用户说没有新提交但改过接口：使用 `--assume-changed`，或交互回答"是"；展示差异并确认。
- 不要为了推进流程而跳过"询问用户/确认"这一步。

## 完成判据

- 首次：`sync/sync-state.json` 有 `firstSync.at`；`spec/endpoint-map.json` 与 Apifox 一致；环境 baseUrls 与 endpoint serverId 已对齐；**云端快照已记录**。
- 增量：基线、云端快照、`pendingDrift` 更新一致；被跳过的接口已向用户报告并给出收敛方式；受影响的用例/场景已提醒；失败时有清晰错误与未更新状态说明。
- 每次真实同步后如怀疑云端被动过：`--drift-check` 一跑便知，零写入。
