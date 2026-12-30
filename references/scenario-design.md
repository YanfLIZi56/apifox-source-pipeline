# Scenario Design · 多步业务场景与动态变量（Phase 6）

目标：产出 `scenarios/design.json`，再转成 Apifox 场景用例执行。**鉴权凭证的来源与注入方式全部来自 `analysis/auth-analysis.json`，不写死 `data.access_token` 或 `Authorization: Bearer`。**

## 1. 从 auth-analysis 出发

对场景中涉及的每个鉴权方案 `scheme`：

### 凭证怎么取（`scheme.issue`）

- `issue.body[]`：`path` 是响应体 JSONPath（如 `$.data.access_token` 或别的字段）。登录/注册步骤后置提取器：
  `subject=responseJson, expression=<path>, variableName=<variable>, variableType=其 scope（通常 globals）`。
- `issue.cookies[]`：`name` 是 Set-Cookie 名。优先依赖 Apifox 运行器的 Cookie Jar 自动保存并回带同域后续请求；如果后续步骤是跨域名/需要显式 Cookie，提取 `subject=responseCookie, expression=<cookie 名>` 到变量，再在后续 `Cookie` 头写 `name={{value}}`（或 Apifox cookie 参数）。
- `issue.headers[]`：`name` 是响应头名。提取 `subject=responseHeader, expression=<header 名>` 到变量，再按 `guard.credential` 注入请求头。
- 一个 scheme 可能有多个来源（access token 在 body + refresh token 在 Cookie）；从 `issue` 里全部覆盖需要的。Refresh 机制存在时，可在 token 过期前执行刷新步骤或先做受保护步骤。

### 业务步骤怎么带（`scheme.guard.credential`）

- `credential.in = header`：在后继业务步骤的 `request.headers[credential.name] = credential.prefix + '{{variable}}'`。
  例：`name=Authorization, prefix="Bearer "` → `Authorization: Bearer {{app_token}}`；`name=X-Token, prefix=""` → `X-Token: {{app_token}}`。**名字与前缀以源码/探测为准。**
- `credential.in = cookie`：依赖 Cookie Jar，或 `request.cookies[credential.name] = '{{variable}}'`（若提取了 Cookie 值）。
- `credential.in = query`：`request.query[credential.name] = credential.prefix + '{{variable}}'`。
- 多个 scheme（如用户端/管理端）：每个步骤通过 `auth.scheme` 指明使用哪套；变量名带方案前缀（`app_token`、`admin_token`），避免覆盖。
- 公开/登录步骤不要带业务鉴权头；需要鉴权的步骤不要漏带。

## 2. 变量作用域与命名

- Token / Refresh Token / 长期 API Key：`scope: "globals"`（全局变量，可跨场景/用例复用；注意并发场景互相覆盖测试账号状态）。
- 步骤间临时 id（`session_id`、`order_id`）：`scope: "local"`，避免污染全局变量。
- 顶层 `variables` 可声明由环境或夹具预先提供的变量。
- 每个 `{{var}}` 必须在本步骤之前被提取（或顶层声明）；`validate.mjs` 会检查引用顺序。
- 不要写真实 token 值到设计文件或报告；示例用 `${token}`/占位符。

## 3. 场景结构

- 选择用户真实核心业务链路（登录/注册 → 查询 → 创建 → 更新/确认 → 清理）；一条场景聚焦一条链路，不要塞所有接口。
- 每步至少断言 HTTP 状态与业务码；关键步骤断言关键业务字段（`data.access_token exists`、创建的 id 存在、受影响行数 = 1 等）；未授权/拦截场景可按 `failureShape` 断言。
- **清理**：最后用前面提取的 id 删除/关闭测试数据；没有删除接口时说明残留数据与重复执行前的清理方式。
- 场景需要可重复执行：唯一手机号/随机后缀、删除创建的数据、测试环境夹具重置；每次执行前确认环境可用。
- SSE/流式或依赖大模型生成的步骤不放进自动断言场景，或明确只断连接/首包；无须强塞。

## 4. 写入 Apifox

按已有 `apifox-test-scenario` skill 的规则：

1. 字段层设计落盘到 `scenarios/design.json`，先跑 `node <skill>/scripts/validate.mjs .apifox-agent`（校验变量先后与鉴权注入是否符合 `auth-analysis`）。
2. `test-scenario create --project <id> [--branch ...] --name ... --folder-id ... --priority ...` 创建元数据；再用 `test-scenario update <id> --file out-scenario-update.json` 写步骤。
3. `out-scenario-update.json`（`test-scenario-update` schema）每步：
   - `id`: `step-1`… `number` 从 1 递增；`name`；`type: "http"`；`bindType: "API"`；`syncMode: "MANUAL"`；
   - `httpApiCase`: `{ apiDetailId (来自 spec/endpoint-map.json), projectId, name, parameters: { path/query/header/cookie }, requestBody: {type:"application/json", data:"<JSON字符串>"} 或 {type:"none"}, postProcessors: [断言/提取器] }`；
   - 提取器 processor：`{type:"extractor", data:{variableName, variableType:"globals|local", subject:"responseJson|responseHeader|responseCookie", expression}, enable:true, defaultEnable:true}`；
   - 断言 processor：`{type:"assertion", data:{name, subject:"httpCode|responseJson|...", comparison, value, path}, enable:true, defaultEnable:true}`。
   - 写入前 `apifox cli-schema get test-scenario-update` 并 `apifox cli-schema validate test-scenario-update --file ...`；先 `create` 元数据再 `update`（create 不保存 steps）。
4. 运行：`apifox test-scenario run <scenarioId> --project <id> -e <envId> [--branch ...] -r "cli,html,json" --out-dir reports`。
5. 需要更新已有场景时先 `test-scenario get <id> --with-case-detail` 看清已有步骤结构；同名场景先 list 再 update，避免重复创建。

## 5. 重要细节（来自实际踩坑）

- **绑定接口步骤会按接口定义展开参数**：如果 `Authorization`（或你项目的凭证 Header）没有写进 OpenAPI 的接口参数，CLI 展开时会把你在步骤里传的 header 丢掉。`build-openapi.mjs` 已按 `auth-analysis` 给受保护接口补了显式凭证参数，所以先重新 build/同步文档，再写场景。
- 绑定接口步骤会自动补齐该接口 DTO 的默认/空字段（例如登录 body 被补 `phone:""`、`captcha:""`，确认接口被补 `diaryDate:""`）。通常无害；若真实后端严格校验空字符串，改用 `customHttp` 步骤或调整接口文档/请求体。运行失败时按 `failure-triage.md` 检查。
- 路径/查询/Header 里的 `{{var}}` 是运行时替换；写在 JSON 字符串里的 `"id": "{{id}}"` 也会被替换（数字字段传字符串时确认后端能否反序列化；必要时用 `customHttp`/前置脚本）。
- 登录/注册响应可能因环境不同（Cookie/Header/包装层）；**必须先用 `auth-analysis.probe` 验证**。`confidence` 低时跑一次场景并检查 token 是否被正确取出；提取失败要显式失败，不要用固定 userId 之类回退掩盖。
- Cookie 鉴权场景要注意 `Path`/`SameSite`/`Secure`/域名；http 测试环境里 `Secure` Cookie 可能不会被发送。

## 6. 完成判据

- `validate.mjs` 通过：所有变量先提取后使用；受保护步骤的凭证注入与 `auth-analysis` 的 `in/name/prefix` 一致。
- Apifox 场景已写好且步骤数与设计一致；回归执行结果（或无法执行的原因）写入 `reports/run-summary.md`，并注明哪些是源码推断未实测。
