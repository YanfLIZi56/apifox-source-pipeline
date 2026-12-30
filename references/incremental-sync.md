# Incremental Sync · 首次全量 + 确认后的增量同步（Phase 4）

`scripts/sync-apifox.mjs` 负责：状态、基线、Git 检查、变更分析、确认门、增量导入、删除接口。全部由 `.apifox-agent/config.json` 驱动，无项目硬编码。

## 命令

```bash
node <skill>/scripts/sync-apifox.mjs .apifox-agent                    # 交互式：变更时询问 y/N
node <skill>/scripts/sync-apifox.mjs .apifox-agent --plan-only        # 只分析并写 sync/change-plan.md，不写入
node <skill>/scripts/sync-apifox.mjs .apifox-agent --yes              # 已审阅报告：确认执行
node <skill>/scripts/sync-apifox.mjs .apifox-agent --assume-changed --plan-only   # 无新提交/无 Git：只看当前差异
node <skill>/scripts/sync-apifox.mjs .apifox-agent --assume-changed --yes
```

- 脚本在非交互终端无法询问确认时会退出码 2，提示需要哪些参数；**不要绕过确认直接写云端**。
- 当用户选择 AI 分支写入时，把分支名写入 `config.apifox.branch`（所有命令自动带 `--branch`）。Apifox 拒绝写入（`Automation caller branch required`）时回到用户确认：开启直接编辑权限，或创建 AI 分支（遵守 `apifox-branch` skill，不自动合并）。

## 状态与基线（工作区 `sync/`）

- `sync/sync-state.json`：`firstSync {at, commit, commitShort, subject}`、`lastSync`、`lastSyncCommit`、`baselineOpenapi`、`history[]`。
- `sync/baseline.openapi.json`：上次写入 Apifox 的 OpenAPI；`sync/snapshots/openapi-<commit>-<time>.json` 每次同步的快照。
- `spec/endpoint-map.json`：`METHOD path -> endpointId`，同步后由 `apifox endpoint list` 刷新。
- 状态文件带 `projectId/branch`；与当前 `config.json` 不一致时脚本报错停止。换项目/换分支请用新的工作区，或归档旧 `sync/` 后重来。

## 行为

### 首次（无 sync-state）

1. 需要已生成且校验通过的 `spec/openapi.json`。
2. 确认后（交互 y 或 `--yes`）全量 `apifox import --format openapi`。
3. 若 `config.apifox.environmentId` + `baseUrl` 存在：同步环境 `baseUrls`——给 `default` 以及项目里每个模块级 server（`servers[].id`、`servers[].moduleId`）都配同一个 baseUrl，避免请求拼成 `http:///...`。
4. 刷新 `spec/endpoint-map.json`，保存基线、快照与 `firstSync`。`--plan-only` 只打印首次计划，不写入、不建状态。

### 之后每次

1. 读 Git（源码目录 `project.sourceRoot` / `repoRoot`）：是否仓库、HEAD、自 `lastSyncCommit` 以来的提交与改动文件、工作区 dirty 状态。
2. 对比基线与最新 `spec/openapi.json`（`openapi-diff.mjs`）：递归比较新增/修改/删除；按参数/嵌套请求体字段/必填/可空/枚举/约束/响应结构/鉴权判定 breaking / compatible；摘要、描述、响应示例等非契约变化为 compatible。
3. 写 `sync/change-plan.md` + `.json`：提交列表、改动文件、接口变化、受影响的已有测试用例（`tests/design.json`）与多步场景（`scenarios/design.json`）。
4. **分支：**
   - Git 有新提交：直接展示分析；有接口变化 → 询问确认后增量；只有提交没有接口变化 → 询问是否把同步进度推进到新提交（`mode: state-only`，不改文档）。
   - 无新提交（即使工作区 dirty）或不是 Git 仓库：**询问用户"最近是否改过接口"**。答否 → 不做任何修改；答是 → 用当前文件的分析结果展示差异，再询问确认后才增量（之后状态里 `lastSyncCommit` 在非 Git 时保持为空，Git 无新提交时也不推进 commit 除非用户确认）。
5. **确认后的增量写入：**
   - 只把 `added + modified` 的接口拼为 `sync/openapi-delta.json`，`apifox import --format openapi --file sync/openapi-delta.json --module-import-mode match-name --overwrite-mode overwrite`；**不传 `--delete-unmatched-resources`**，未涉及接口不动。
   - `removed` 的接口按 `spec/endpoint-map.json` 中的 endpointId 调 `apifox endpoint delete <id>` 逐个删除。
   - 刷新 endpoint-map；更新基线、快照、`sync-state.json`；失败不更新状态（保持上次同步点，可修复后重跑）。
6. 检查结果：`apifox endpoint list` 总数与预期一致；提醒用户受影响的用例/场景。

## 脚本覆盖不了时（Agent 回到真实情况）

- 脚本报错/输出异常/权限或模块匹配不符：先看完整 CLI stdout/stderr、`apifox <cmd> --help`、`cli-schema get`，不要盲改脚本。必要时直接用 `apifox` 命令完成同一动作，再手动更新 `sync/sync-state.json` 与基线（保持字段结构）。
- 用户手动改了 Apifox 里的接口（没经过本流程）：基线会与云端不一致；`--plan-only` 只比本地基线，若怀疑不一致，先 `apifox export` 或 `endpoint get` 抽查，向用户说明后再同步。
- 用户说没有新提交但改过接口：使用 `--assume-changed`，或交互回答"是"；展示差异并确认。
- 不要为了推进流程而跳过"询问用户/确认"这一步。

## 完成判据

- 首次：`sync/sync-state.json` 存在且有 `firstSync.at` / `firstSync.commit`；`spec/endpoint-map.json` 与 Apifox 实际数量一致；环境 baseUrls（若配置）包含模块 server id。
- 增量：`sync/baseline.openapi.json` 更新为本次 `spec/openapi.json`；`lastSyncCommit` 指向已分析的 Git 提交（若为 Git 仓库且用户确认）；受影响的用例/场景已向用户报告；失败时有清晰错误与未更新状态说明。
