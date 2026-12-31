---
name: apifox-source-pipeline
description: 从项目源码生成字段级 OpenAPI 或同步到 Apifox。适用于补接口文档、裁剪复杂 DTO、分析鉴权与接口变更影响、增量同步、设计和执行单接口测试及多步业务场景。不用于无源码的新 API 设计或普通编码。
metadata:
  requires:
    bins: ["apifox", "git", "node"]
  cliHelp: "apifox --help"
---

# Apifox Source Pipeline

Agent 读源码、裁决业务语义并复核结果；脚本校验、编译、计算变化和执行写入。从项目根运行 `node <skill>/scripts/<脚本名>.mjs .apifox-agent [参数]`。`<skill>` 是本文件所在目录，工作区下的路径均相对 `.apifox-agent/`。

## 按意图选一路

| 需求 | 阶段 |
|---|---|
| 源码转 Apifox 文档 | 0 → 1 → 2 → 3 → 4；全流程再做 5、6、7 |
| 只补用例 | 0 → 5 → 7 |
| 只做业务场景 | 0 → 6 → 7 |
| 接口变更影响或增量同步 | 0 → 源码影响检查 → 按需 1–3 → 4；只分析停在计划 |
| 只生成 OpenAPI | 0 → 1 → 2 → 3，离线结束 |

仅在进入相应阶段时读所列参考文件，已读不重读。只补测试时先查已有分析、目标接口和映射，缺什么补什么，不自动重同步。按问题检索 `references/pitfalls.md`；命令或结构不清再读 `references/apifox-cli.md` 和对应 `apifox-*` skill。CLI 大输出用结构化过滤，只取相关 ID、计数、异常和差异；不要把整份导出、schema 或报告带入上下文。

### Phase 0 · 预检

先查 `config.json`、`sync/sync-state.json` 和 `analysis/questions.md`，识别源码根、语言、框架、Git 工作树。初始化用 `assets/config.template.json` 和 `assets/workspace.gitignore`（后者作为工作区 `.gitignore`）。结构看对应 `schemas/*.schema.json`。涉及云端时核对 CLI 版本、登录、项目名与 ID、分支、环境和权限；离线任务不连云端。

只问尚未回答且影响本次任务的问题，一次最多五项，给出建议：

1. 哪个项目、主分支还是 AI 分支？权限受限时由用户选授权直接编辑或 AI 分支；不自行创建、合并。
2. 哪些业务模块或路径需要文档、哪些需要测试？默认排除框架内置接口，保留依赖的登录、刷新等鉴权接口。
3. 哪个测试环境、账号和数据可用？允许哪些探测、注册、写操作和清理？无环境经同意才按 `references/local-stub.md` 建本地契约桩。
4. 验证码等外部依赖有无测试方案？无则记录限制与跳过原因。
5. 是否允许把这些字段、示例和测试数据上传到所选项目？先脱敏。

决定写入配置，假设和待确认项写入 `analysis/questions.md`。**不碰生产，不泄露凭证**：密码、密钥、真实 token、Cookie 不进文件、日志、报告或聊天。未授权只做本地分析。云端写入前确认项目、分支、对象和影响；覆盖、删除、收养、合并单独确认。遇错误核对真实源码和脱敏响应，不绕过校验、登记表或确认门。

### 源码影响检查

已有分析时执行 `source-impact`，不带 `--record`。它比较工作树内容，含未提交和未忽略的新文件，不代替路由发现、契约 diff 或云端审计。缓存仅覆盖已登记依赖，不自动推断调用图。

- `hit`：已索引输入未变，复用已复核分析。仍要检查用户指出的变化、忽略文件、外部依赖及运行配置。
- `partial`：从 `tmp/source-impact.json` 取变化文件和关联 operation。重查变化文件的**全部路由**、新增调用方及共享影响；依赖不完整或作用域扩大就全量复核。
- `full`、无 Git、错误或证据无法定位：全量复核，不按零变更处理。首次直接从阶段 1 开始。

### Phase 1 · 路由和鉴权

读 `references/source-analysis.md`。同构模块先比较差异，再追踪特例；已有文档仅作线索。`analysis/inventory.json` 记录范围内每条 `METHOD /path`、参数位置、请求模型、响应包装与错误、上传/SSE、废弃状态、`authSchemeId` 或公开依据。

证据用 `sourceRoot` 相对路径加行号，如 `src/Order.java:42`。每个接口写 `sourceRefs`，模型字段写 `sourceRef`。把未体现在证据里的 Service、Mapper、SQL、公共路由或全局配置列入每个受影响接口的 `dependencies` 路径数组。不要只记方法名。

读 `references/auth-analysis.md`，写 `analysis/auth-analysis.json`。分别追踪签发点 `issuedBy`、凭证返回位置 `issue` 和业务守卫 `guard`，包括白名单、名称、前缀、权限和失败形状。禁止假定 Bearer 或固定 JSONPath。获准后在测试环境正向探测，记录脱敏 `probe`；未验证就标明推断和置信度。

### Phase 2 · 按接口裁决字段

读 `references/dto-field-analysis.md`。对每个有请求体的 operation 追踪绑定、校验、序列化、业务读取、映射和数据库。生成式项目先看 DDL；非空且无默认值只是线索，还要排除服务端填充。复用 DTO 不代表不同接口收相同字段。

在 `analysis/field-analysis.json` 逐层裁决对象和数组元素：

- `fields` 写名称及差异，核对类型、格式、必填、可空、约束、说明、示例；类型和 `evidence` 等可从模型继承，`required` 默认 false。无模型时显式写全。
- `excluded` 写原因、分类和证据；公共排除用 `exclusionDefaults` 按模型或 `_global` 声明一次，显式包含优先。嵌套用 `fields` 或 `items.fields`，每层检查遗漏和冲突。
- 结构证据与业务结论分别核实，继承字段声明不能证明业务必填。结论不明就提问，不编造证据。

描述过两关：**代码库主人测试**，是否有值得提醒的行为？**同框架迁移测试**，搬到别的同框架项目仍成立吗？删除空话，把共性上提，保留使用者需要的信息。

| 层级 | 内容 |
|---|---|
| 项目级 | 统一响应、业务码、鉴权格式、分页约定，只写一次 |
| 接口级 | 特有权限、数据隔离、状态变化、级联和副作用 |
| 字段级 | 单位、枚举、非显然的默认值及约束 |

正例：“经费（万元），省略按 0 处理”“更新会替换全部成员，须含一名主持人”。反例：“由 JwtFilter 查 Redis，见 Auth.java:32”。实现细节和证据留在分析产物。

### Phase 3 · 编译评审

读 `references/openapi-contract.md`。运行 `validate`，修复全部错误，再运行 `build-openapi`。抽查 `spec/openapi.json` 中嵌套裁剪、鉴权参数、响应和描述。汇报覆盖、字段去留、证据缺口和未决问题。仅在源码与分析一致、复核通过后显式 `source-impact --record`；不能建立索引时保持全量复核。记录不表示用户已批准上云。

### Phase 4 · 同步

读 `references/incremental-sync.md`。先 `sync-apifox --plan-only`，核对项目名、分支、云端接口数和快照接口数；首次离线计划缺云端信息，写前另查。首次全量，之后只同步增量。只审计用 `sync-apifox --drift-check`。展示变更、破坏性影响和人工修改，用户批准后才 `--yes`。确认异常或删除须按报告另行授权。回读核对 `spec/endpoint-map.json`、快照、`pendingDrift` 和受影响的用例，明确哪些未写入。

### Phase 5 · 单接口用例

读 `references/test-design.md`。在 `tests/design.json` 按业务风险设计独立、可重复的正向、负向、边界、权限、幂等或状态用例。每条有稳定 `id`、输入、前置与清理、预期依据、HTTP 状态码、业务码及关键字段断言。鉴权来自已核实方案。无法验证的 SSE、验证码等写 `skipped.reason` 和解除条件。

**用例与场景唯一写入口是 `apply-payloads.mjs`，禁止直接调用 CLI 创建或更新。** 核对同步状态、分类 ID、已有远端内容和完整替换范围。运行 `validate` → `gen-case-payloads` → `apply-payloads --cases` 预检；确认后追加 `--yes`。按登记 ID 在授权测试环境执行。场景同样遵守此规则。

**执行失败时**按顺序分诊，保留原断言，不得为变绿而删除、放宽断言或跳过失败。

| 分类 | 判断与处理 |
|---|---|
| 1. 环境/配置 | 超时、连接拒绝、空 URL：查环境 ID、服务映射、端口与运行器 |
| 2. 夹具/数据 | 账号无效、重复数据、依赖 ID 失效：查前置、唯一性和清理 |
| 3. 用例/断言 | 对照请求、契约和响应查 JSONPath、类型、变量顺序与前缀 |
| 4. 鉴权机制判断错误 | 登录成功但凭证为空或普遍未登录：重查签发和守卫，修正分析、提取与注入 |
| 5. 契约/文档不一致 | 对照源码、实测和 OpenAPI，修分析、重编译并评估增量 |
| 6. 真实缺陷 | 前置和断言正确仍可复现：保留脱敏请求、预期与实际，报告并待确认 |

`reports/run-summary.md` 每条写：用例/步骤 → 分类 → 证据 → 根因 → 处理 → 是否需确认。修复后重跑受影响项，证据不足标待查。

### Phase 6 · 多步场景

读 `references/scenario-design.md`。`scenarios/design.json` 记录稳定 `id`、前置、步骤和清理。按 `issue` 从响应体、响应头或 Cookie 提取，按各步 `guard.credential` 注入 header/cookie/query。先提取后使用，业务 ID 用 `local`，凭证按方案隔离。绑定请求补发非法参数时用 `transport: "customHttp"`，核对完整测试 URL。

运行 `validate` → `gen-scenario-payloads` → `apply-payloads --scenarios` 预检，获准后追加 `--yes`。核对步骤数与变量链，在已确认环境运行；失败按 Phase 5 分诊并复测。

### Phase 7 · 交接

报告通过、失败、跳过、未覆盖、残留数据和下一步。区分真实测试环境、本地桩结果与源码推断。复用工作区断点续跑，不手改同步状态或登记表。默认不生成 CI、Runner 或定时任务。
