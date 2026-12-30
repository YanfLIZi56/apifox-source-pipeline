# OpenAPI Contract · 编译与评审（Phase 3）

目标：把已校验的分析产物编译成 `spec/openapi.json`，并在写入 Apifox 前给用户一份可读的评审摘要。

## 步骤

```bash
node <skill>/scripts/validate.mjs .apifox-agent
node <skill>/scripts/build-openapi.mjs .apifox-agent
```

- `build-openapi.mjs` 是通用编译器，**不识别任何具体项目**。映射关系：
  - `config.openapi` → `info`、`servers`、`tags` 描述；
  - `inventory.endpoints` → paths/operations（`operationId`、summary、tag、参数、requestBody 是否存在、security、responses）；
  - `field-analysis.operations[operation]` → **内联请求体 schema**（按 operation 裁剪后的字段、required、nullable、description、constraints、example）。差分式输入（字段继承 + `exclusionDefaults`）由 `resolveFieldAnalysis` 先解析成完整视图再渲染，与绝对式产物逐字节等价；
  - `auth-analysis.schemes` → `components.securitySchemes`、每个受保护 operation 的 `security`，并在受保护 operation 的 `parameters` 里补一条显式的凭证参数（描述只含使用格式一句，遵循 `description-style.md`）。这一条很关键：Apifox CLI 在展开场景步骤时会按接口定义重建参数，**接口定义里没有的 Header 会被丢掉**；同时它也让文档本身写清鉴权要求。
  - `inventory.endpoints[].responses` 优先作为每个接口的响应；没有时回退到 `config.openapi.responseEnvelope`（HTTP 状态、Content-Type、schema、成功示例）。SSE 接口（`streaming=true`）默认用 `text/event-stream` + `string` schema；需要更精确就在 `inventory.responses` 里写明。
- **描述风格**：接口/字段描述遵循 `references/description-style.md`（证据留工作区、约定写一次、只写特有行为）；编译器不再把 `sourceRefs` 回填进无描述接口——发现描述空洞应回到 `inventory`/`field-analysis` 补业务行为，而不是补源码位置。

## 校验与评审

生成后检查：

- `paths` 数量与 operation 数量与 `inventory` 一致；`requestBody` 的 schema 里**没有**被 `excluded` 的字段；`required` 与 field-analysis 的 `required:true` 一致；嵌套对象/数组对象属性正确；`nullable` 只出现在该出现的字段；
- 受保护接口有 `security` 与凭证参数，公开接口（登录/注册/验证码）没有误加鉴权；
- 响应 Content-Type 正确（JSON / `text/event-stream` / `multipart/form-data` 等）。

给用户看的评审摘要（简短、可扫）：

- 接口总数、模块分布、新增/未纳入的接口（框架自带/跳过）
- 每个带请求体的接口：保留字段数、排除字段数及典型原因（服务端时间、内部字段、本接口不用）
- 鉴权方案：凭证在哪签发、怎么带、受保护范围、是否做过探测/置信度
- 待确认问题（`analysis/questions.md`）

**用户确认文档后再写入 Apifox。** 若用户要求先看文档，导出 `spec/openapi.json` 或提供 diff/摘要即可，不执行 `sync-apifox.mjs`。

## 编译器表达不了时

- 优先改上游产物：`inventory.endpoints[].responses` / `params`、`field-analysis`、`auth-analysis`、`config.openapi`。
- 尽量不要再手改 `spec/openapi.json`（下次 build 会覆盖）。确需扩展（如 OpenAPI 3.1、callback、webhook、复杂 oneOf/anyOf），在 `spec/openapi.json` 上补齐并在 `analysis/questions.md` 记录原因，或者向用户确认后跳过 `build-openapi.mjs` 直接维护 spec。

## OpenAPI 3.0 约定

- 可空用 `nullable: true`（本 skill 只输出 3.0.3，不使用 JSON Schema 的 `type: ["string","null"]`）。
- 文件上传：multipart/form-data，属性 `type: string, format: binary`；数组文件用 `type: array, items: {type: string, format: binary}`。
- SSE / 流式：`content["text/event-stream"].schema = {type: "string"}`，不做普通 JSON 断言。
- 响应包装（`code/message/data` 或别的结构）来自源码/用户的约定，写到 `config.openapi.responseEnvelope`；本项目不是默认 `Result` 时不要照抄模板。
