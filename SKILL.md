---
name: apifox-source-pipeline
description: 从源码出发把接口精确写入 Apifox 的可复用流水线：读源码/拦截器/复杂 DTO，生成字段级接口文档导入 Apifox（含必填、可空、类型、约束、示例）；设计单接口测试用例与多步业务场景（动态 Token/Cookie/Header 变量），支持首次全量 + Git/OpenAPI diff 用户确认后的增量同步。触发场景：用户要求"把项目接口写到 Apifox / 补接口文档 / 分析复杂 DTO 请求体字段 / 生成接口测试用例 / 做多步场景用例 / 增量同步接口文档 / 分析接口变更影响"。不用于没有源码的全新 API 设计，也不用于与 Apifox 无关的普通编码任务。
metadata:
  requires:
    bins: ["apifox", "git", "node"]
  cliHelp: "apifox --help"
---

# Apifox Source Pipeline

把**源码**变成 Apifox 里可执行的资产：字段级接口文档 → 单接口测试用例 → 多步业务场景 → 增量维护。
Agent 负责读代码与语义判断；`scripts/` 只做校验、编译、diff、同步状态等确定性工作；Apifox 的 CLI 细节与写入规则复用已有的 `apifox-*` skills。

本文件所在目录记为 `<skill>`；被分析项目根目录下的工作区默认为 `.apifox-agent/`。需要写文件、跑命令或提问时直接在用户项目里做，不要只输出计划。

## 按用户意图选择入口

| 用户意图 | 要走的阶段 |
|---|---|
| 只有源码，要接口文档 / 全流程 | 0 → 1 → 2 → 3 → 4（用户还要测试则继续 5 → 6 → 7） |
| 文档已有，只补测试用例 | 0 → 5 → 7（缺分析产物先回到 1–3；按需） |
| 只加多步业务场景 | 0 → 6 → 7（缺 `auth-analysis.json`/`field-analysis.json` 先补） |
| 代码改了，增量同步文档 | 0 → 1 → 2 → 3（只重分析变化部分）→ 4 增量 |
| 明确只要生成 OpenAPI、不写 Apifox | 0 → 1 → 2 → 3，停在 `spec/openapi.json` |

## 开始前先读（按当前阶段按需加载）

- 每轮开始：`references/preflight.md`
- 阶段 1：`references/source-analysis.md`（含同构模块差分阅读）、`references/auth-analysis.md`
- 阶段 2：`references/dto-field-analysis.md`（含 DDL 优先与差分写法）、`references/auth-analysis.md`
- 阶段 3：`references/openapi-contract.md`、`references/description-style.md`
- 阶段 4：`references/incremental-sync.md`
- 阶段 5：`references/test-design.md`、`references/failure-triage.md`、`references/cli-schema-cheatsheet.md`
- 阶段 6：`references/scenario-design.md`、`references/cli-schema-cheatsheet.md`
- 需要本地契约桩时（用户已同意）：`references/local-stub.md`
- 任何时候：`references/pitfalls.md`（含 CLI 已知坑与 Windows 控制台处理）、`references/apifox-cli-map.md`

**token 纪律**（全流程通用）：读的每一页都要付上下文成本——同构模块先差分再深读；CLI 大 JSON 落盘后 grep 关键行，不整段读回；描述遵循 `description-style.md` 的两条判据，不为"显得详细"付 token。

如果环境里有 `apifox-cli`、`apifox-import-export`、`apifox-test-case`、`apifox-test-scenario`、`apifox-test-automation`、`apifox-branch`、`apifox-cli-checkup` 这些 skill，CLI 命令、payload 规范与权限规则以它们为准；没有时用 `references/apifox-cli-map.md` 的兜底说明并优先查 `apifox <cmd> --help` / `cli-schema`。

## 工作区（默认 `<项目根>/.apifox-agent/`）

```
config.json                   项目/Apifox/OpenAPI/范围/运行配置（模板见 assets/config.template.json）
analysis/inventory.json       接口清单 + 原始模型（只记事实，每条带 sourceRef）
analysis/auth-analysis.json   鉴权方案：凭证在哪签发、怎么带、拦截器/守卫、失败形状、探测结果
analysis/field-analysis.json  按 operation 的请求体字段裁决（include/exclude/类型/必填/可空/说明/示例/证据）
analysis/questions.md         需要用户确认的问题与假设（最多 5 条，带默认建议）
spec/openapi.json             编译出的 OpenAPI 3.0
spec/endpoint-map.json        METHOD path -> Apifox endpointId（同步后生成）
tests/design.json             单接口测试设计（语义层）
scenarios/design.json         多步场景设计（语义层）
sync/sync-state.json          首次/最近同步时间、Git 提交、历史
sync/baseline.openapi.json    上次写入 Apifox 的 OpenAPI 基线
sync/change-plan.md/.json     增量分析报告
reports/                      运行结果与收尾报告
```

初始化工作区时从 `assets/config.template.json` 复制配置，并把 `assets/workspace.gitignore` 复制为 `.apifox-agent/.gitignore`。字段命名与结构以 `schemas/*.schema.json` 为准。

## 主流程

### Phase 0 · 预检与范围确认

读 `references/preflight.md` 并执行。确认：源码根目录与语言/框架、Apifox CLI 登录、项目/分支/环境、AI 写入权限、用户要覆盖的业务接口范围、是否允许探测测试环境、测试账号/验证码方案。
写作范围前**先问用户**：项目里常有框架自带/管理后台接口不需要测；让用户圈定业务模块或路径。登录/注册等鉴权接口始终保留在文档里（测试与场景需要）。
完成判据：`config.json` 已创建并写入用户选择；未决问题进 `analysis/questions.md`。

### Phase 1 · 源码侦察 → `analysis/inventory.json`

读 `references/source-analysis.md`。Agent 直接读源码（不是运行固定扫描器）：Controller/路由、参数绑定（path/query/header/cookie/body）、响应包装、鉴权归属、SSE/文件上传/废弃接口、来源 `sourceRefs`。已有 swagger/springdoc/OpenAPI 可当脚手架，但以源码为准。
随后做**鉴权发现**（`references/auth-analysis.md`）→ `analysis/auth-analysis.json`：读签发凭证的登录/注册/刷新代码，读业务接口的拦截器/Filter/Security/守卫/中间件，确定凭证位置（body/Set-Cookie/响应头）、业务请求如何携带（header/cookie/query、前缀）、受保护路径与失败响应；如仓库允许探测，做一次正向登录/注册请求验证并回写 `probe`。
完成判据：范围内路由全部有条目；每个受保护接口有 `authSchemeId` 或明确的公开理由；token 位置与校验位置都来自源码证据（不假设 `Authorization: Bearer`）。

### Phase 2 · 请求体字段裁决 → `analysis/field-analysis.json`

读 `references/dto-field-analysis.md`。**MyBatis/生成式代码先扫 DDL**（NOT NULL 无默认列 = 硬必填，DDL COMMENT = 枚举说明），再对**每个带请求体的接口**（按 operation，不是按类共享）逐字段分析 Controller → Service → Mapper/XML/SQL → Entity/校验注解/序列化注解：
- 差分写法省 token：操作 `fields` 只写 `name` + 业务差异，`type/nullable/evidence` 从 inventory 模型继承；样板排除用 `exclusionDefaults`（`_global` 或按模型）声明一次；include 优先于默认排除（逃生舱）。
- 需要的字段进 `fields`，写 `type`、`format`、`required`、`nullable`、`description`、`example`、`constraints`、`evidence`；
- 不需要的字段进 `excluded`，写 `reason`、`category`、`evidence`（例如本接口不读、服务端自动填充、内部软删、序列化忽略）；
- 嵌套对象/数组对象递归写 `fields`/`items.fields` 与对应的 `excluded`；
- 每个字段必须有证据（显式 `evidence` 或可继承的模型 `sourceRef`）；不确定的写进 `questions.md`，并给默认假设与 `confidence`，不要猜成事实。
完成判据：`node <skill>/scripts/validate.mjs .apifox-agent` 退出码 0；每个模型字段都有 include 或 exclude 去向；零个"无证据"结论。

### Phase 3 · 编译 OpenAPI 并评审

读 `references/openapi-contract.md`。运行：

```bash
node <skill>/scripts/validate.mjs .apifox-agent
node <skill>/scripts/build-openapi.mjs .apifox-agent
```

`build-openapi.mjs` 只做通用编译：按接口把 `field-analysis` 渲染成内联请求体 schema（含 required/nullable/description/constraints/example）；来自 `auth-analysis` 的鉴权写入 `securitySchemes`、`security`，并给受保护接口补显式的凭证参数（便于 Apifox 场景步骤覆盖 Header/Cookie/Query）；响应优先用 `inventory.responses`，没有时回退到 `config.openapi.responseEnvelope`。

向用户展示一份简短评审摘要（接口数、模型与字段保留/排除情况、鉴权方案、未决问题），请用户确认文档后再进入写入。完成判据：`spec/openapi.json` 生成且校验通过；用户确认。

### Phase 4 · 写入 / 增量同步到 Apifox

读 `references/incremental-sync.md`。先确认 Apifox 写入权限：
- 写入被 AI 权限拦截（`Automation caller branch required`）→ 让用户选：开启直接编辑权限，或基于 AI 分支写入；不要默认替用户创建 AI 分支。选择写入 `config.json` 的 `apifox.branch` / `apifox.writeMode`。
- 首次同步才全量；之后只做增量。**每次增量前做 drift 审计**：脚本对比「云端导出 / 上次快照 / 本次期望」三方，人工修改/冲突的接口跳过并报告（`--force-drift <key>` 放行），中断重跑自动判 already-written 不重复写入；怀疑云端被动过时用 `--drift-check` 只审计不写入。统一入口：

```bash
node <skill>/scripts/sync-apifox.mjs .apifox-agent            # 交互式，变更会询问 y/N
node <skill>/scripts/sync-apifox.mjs .apifox-agent --plan-only  # 只分析（含 drift 审计），不写入
node <skill>/scripts/sync-apifox.mjs .apifox-agent --drift-check  # 全量审计：drifted/仅云端/快照缺失，零写入
```

- 脚本能处理的情况（首次全量、Git 提交+diff、确认门、drift 六态、增量 import、删除接口）直接让脚本做；
- 脚本无法处理或返回确认/错误时（例如输出格式异常、权限受限、非 Git 仓库、用户说没有新提交但改过接口），**回到真实情况**：读 `sync/change-plan.md` + `sync/drift-report.md`、直接调用 `apifox` 命令或查 `git`/源码确认，再向用户提问；不要卡在脚本上。
- 新增/修改接口用 delta OpenAPI 导入；被删接口按 `endpointId` 调 `endpoint delete`（被手改过的逐条确认）；同步后核对 Apifox `endpoint list` 与期望数量一致。
完成判据：Apifox 接口与预期一致；`sync/sync-state.json`（含 `pendingDrift`）与云端快照已更新；如影响已有用例/场景，向用户报告。

### Phase 5 · 单接口测试用例

读 `references/test-design.md`。按用户圈定的业务范围设计 `tests/design.json`，**结合业务语义**，不要机械地每个接口一条正一条负：按接口复杂度决定正向/负向/边界值/安全性/幂等性/状态流转/数据隔离等数量；每条用例有明确输入、oracle/依据、断言（HTTP + 业务码 + 关键字段）。跳过 SSE、AI 生成、验证码等不确定接口并写清 `skipped.reason`，除非用户提供可验证方案（万能验证码、验证码查询接口、OCR 脚本等）。
受保护接口按 `auth-analysis` 决定用例的鉴权方式（环境 Token、前置登录、或放进多步场景），不要写死 `userId` 或空 Token；前置脚本在 design 里声明（顶层 `scripts` + 用例 `preScript`）。
必须使用本地桩验证时按 `references/local-stub.md` 生成并在报告里标注"本地桩结果"。
机械转换交给渲染器（`node <skill>/scripts/gen-case-payloads.mjs .apifox-agent`，判断归 design、渲染归脚本；`raw` 逃生舱、未知结构响亮失败），再按 `apifox-test-case` skill 的规则执行：`cli-schema validate` → create/update（同名先 list）→ run。失败按 `references/failure-triage.md` 分诊；不要为了让测试变绿而放宽断言，先判断是环境/夹具/用例/契约/代码问题。
完成判据：用例已写入 Apifox；运行结果写入 `reports/run-summary.md`；跳过项有原因。

### Phase 6 · 多步业务场景 + 动态变量

读 `references/scenario-design.md`。**不预设 token 位置或鉴权位置**，全部依据 `auth-analysis.json`：
- 登录/注册等签发步骤按 `issue` 生成提取器：响应体用 `responseJson` + path；`Set-Cookie` 用响应 Cookie（可依赖运行器 Cookie Jar 或提取变量后 `Cookie` 头）；响应头用 `responseHeader`。
- 受保护步骤按 `guard.credential` 注入：header/cookie/query 的名称、前缀（`Bearer `、`Token ` 或无前缀）来自源码或探测结果；多套鉴权并存时每步绑定各自 scheme 与变量。
- 步骤间 id 用 `local` 变量，Token 等全局凭证按 `auth-analysis` 用 `globals`；最后做清理步骤。
- 绑定步骤会按接口定义补发全部 query 参数（方括号参数名会被 CLI 未编码发送，见 pitfalls #29）：这类步骤在 design 里声明 `transport: "customHttp"`。
- 若探测不可用：基于源码产出设计并标注 confidence；在能跑的环境里先执行一次，若失败按 `failure-triage.md` 的"鉴权判断错误"复查 guard 源码并修正 `auth-analysis`。
用 `node <skill>/scripts/gen-scenario-payloads.mjs .apifox-agent [design 文件...]` 渲染 payload，再按 `apifox-test-scenario` skill 写入（`test-scenario create` 元数据 → `update --file` 步骤，`cli-schema validate` 先行）。执行前确认测试环境就绪；结果与限制写入报告。
完成判据：`validate.mjs` 通过（变量先提取后使用、鉴权注入与 `auth-analysis` 一致）；场景已写入；用户知道哪些验证过、哪些仍是源码推断。

### Phase 7 · 收尾与交接

更新 `sync/sync-state.json` 与 `reports/run-summary.md`：接口文档覆盖、字段裁决摘要、鉴权方案与探测状态、用例数量与分类、跳过项、场景与变量链、待确认问题、下一步命令。告诉用户哪些跑了真实环境、哪些是本地桩、哪些只是源码推断。需要断点续跑时，下一个 Agent 读 `config.json`、`sync/sync-state.json`、`sync/baseline.openapi.json` 与工作区产物即可继续。

## 不可越过的红线

- **写 Apifox 云端前必须得到用户对目标项目/分支的一次确认**；删除接口、覆盖已有资源、合并 AI 分支等破坏性操作单独确认。
- **不碰生产**：探测登录、跑测试只用用户确认的测试环境或本地桩；没有环境就询问或按用户同意生成项目专属本地契约桩，并标注"本地桩结果"。
- **不泄露凭证**：不把 token、Cookie、密码、密钥写入工作区、日志或报告；示例用占位符；探测结果脱敏（只记录位置、字段名、Cookie 名）。
- **结构事实来自源码 + 证据**：字段、类型、必填、可空、鉴权位置必须有 `file:line` 或探测证据；不能编造字段或默认所有项目都用 `data.access_token` / `Authorization: Bearer`。
- **脚本是辅助**：脚本报错、输出异常或覆盖不了现场时，脱离脚本去读真实响应 / 源码 / 问用户；不要为了绕过校验而改小校验器或删断言。
- **跳过要说清楚**：不确定的接口（SSE、AI 生成、验证码）列入 `skipped` 并写明原因和用户可提供的解决方案。
- 默认不生成 CI 模板 / Runner / 定时任务，除非用户明确要求。

## 辅助脚本速查（均零依赖 Node，参数缺省为 `.apifox-agent`）

```bash
node <skill>/scripts/validate.mjs .apifox-agent          # 校验产物 + 交叉引用 + 变量/鉴权一致性
node <skill>/scripts/build-openapi.mjs .apifox-agent     # 分析产物 -> spec/openapi.json
node <skill>/scripts/openapi-diff.mjs old.json new.json  # 契约 diff（--json / --fail-on-breaking）
node <skill>/scripts/sync-apifox.mjs .apifox-agent       # 首次全量 / Git+diff 增量 / 确认门；导入后自动对齐环境 baseUrls 与 endpoint serverId
node <skill>/scripts/sync-apifox.mjs .apifox-agent --plan-only --assume-changed
node <skill>/scripts/sync-apifox.mjs .apifox-agent --drift-check            # 只审计云端 drift，零写入
node <skill>/scripts/sync-apifox.mjs .apifox-agent --yes --force-drift "POST /orders"   # 放行人工修改/冲突接口
node <skill>/scripts/gen-case-payloads.mjs .apifox-agent     # tests/design.json -> test-case-create payload（Phase 5 渲染器）
node <skill>/scripts/gen-scenario-payloads.mjs .apifox-agent [design 文件...]  # 场景 design -> test-scenario-update payload（Phase 6 渲染器）
node <skill>/tests/selftest.mjs                            # 离线自测（不访问网络/云端）
```

脚本无法覆盖的情况看 `references/pitfalls.md`；Apifox CLI 具体命令看 `references/apifox-cli-map.md`、payload 速查看 `references/cli-schema-cheatsheet.md` 与已有 `apifox-*` skills。
