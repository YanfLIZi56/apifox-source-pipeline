# Phase 4 · 增量与人工修改

在业务项目根执行 `node <skill>/scripts/sync-apifox.mjs .apifox-agent [选项]`。`config.apifox.branch` 选定后保持不变；`Automation caller branch required` 时让用户选择直接编辑授权或 AI 分支。换项目或分支用独立工作区，不复用映射和登记表。多模块须核对 `apifox.moduleId` 与按 `info.title` 匹配的导入模块相同。

1. `--plan-only` 预览。首次离线不查云端，另查真实项目名、分支、云端接口数，快照数为 0；无状态是全量覆盖，已有资源需单独确认，不能检测首次快照前的手改。增量读 `sync/change-plan.md` 和 `sync/drift-report.md`。核对四值、影响范围、删除和环境 baseUrls 更新范围。
2. 确认后 `--yes`；无新提交或非 Git 时确认确有变更才加 `--assume-changed`。退出码 2 表示还需确认。只审计已有基线用 `--drift-check`，不写云端。导出、权限、模块、基线异常先排查；旧工作区须恢复可信快照，不能拿本地 spec 冒充，也不要删状态重跑全量。
3. `sync/baseline.openapi.json` 是上次本地期望，用于算 delta；`cloud-snapshot.openapi.json` 和 `cloud-hash.json` 来自同步后真实导出。按 operation 规范化精确比较，不模糊匹配。

| delta 内的云端状态（按优先级） | 处理 |
|---|---|
| 等于本次期望 | already-written，中断重跑不重复导入 |
| 等于快照且无待处理差异 | clean，写入 |
| 云端和快照都没有且非遗留冲突 | new，写入 |
| 仅云端有 | 撞人工创建，跳过 |
| 仅快照有 | 人工删除，跳过 |
| 人工修改或未收敛 | drift，跳过 |

仅云端草稿、delta 外修改只报告，不自动覆盖。用户确认具体后果后才加 `--force-drift "POST /orders"`（覆盖人工修改、人工创建或复活删除）；`--force-drift --all` 需批准全部冲突。删除独立逐项 `--confirm-delete="GET /orders/{id}"`，不使用批量清理。异常中止：漂移至少 3 且超过 delta 的 30%，或超过 10；快照缺失至少 30%；已写入与 clean 混现疑似部分生效。核实目标、原因和当前摘要后才传 `--confirm-risk=<本轮值>`，普通 `--yes` 不替代。

同步后核对实际写入数、接口映射和 `sync-state.json` 的 `pendingDrift`。快照刷新不等于接受人工版。接受则让分析与云端一致；恢复本地版需重新进入 delta 再明确放行。首次导入中断、回读失败时先人工核对，禁止盲重试。

## 检测盲区

- `x-apifox-*` 等扩展：UI 属性顺序、显隐、状态、目录移动不可见；tags 和参数重排不计变化。
- 无类型且 nullable 归为 null；空描述、空响应 headers、空参数 example 视为缺省；参数 example 字符串化，数字与等值字符串无法区分。
- 仅覆盖 `scripts/lib/drift.mjs` 提取的 operation 字段；不解析共享 `$ref` 目标、路径级继承、项目设置或所有扩展。此类修改另查原始导出。审计与写入非事务，避免同时编辑。
- CLI 升级后仅在已授权的独立实验分支复跑 `tests/roundtrip.mjs`，样例通过不代表所有契约等价。
