# Scenario Design · 多步业务场景与动态变量（Phase 6）

## 按 `analysis/auth-analysis.json` 传递变量

在签发步骤的 `extract[]` 填 `variable`、`scope` 和下表两列。按需要提取访问和刷新凭证，过期前刷新，不能混用。

| `scheme.issue` | `subject` | `expression` |
|---|---|---|
| `body[]` | `responseJson` | `path`（JSONPath） |
| `cookies[]` | `responseCookie` | Cookie 的 `name` |
| `headers[]` | `responseHeader` | 响应头 `name` |

受保护步骤写 `auth.scheme`。按 `guard.credential.in` 将 `name` 放在 `request.headers`、`request.cookies` 或 `request.query`，值为真实 `prefix` 加占位符，如 `Bearer {{app_token}}` 或 `{{admin_token}}`。同域且运行器支持时可用 `auth.cookieJar: true`。公开步骤不加业务凭证。

请求只引用顶层已提供的 `variables` 或之前步骤提取的变量。默认 `local`；确需跨场景共享才按授权用 `globals`，按账号和方案隔离，避免并发覆盖。只写占位符。

## 场景结构

- 选择用户真实核心业务链路（登录/注册 → 查询 → 创建 → 更新/确认 → 清理）；一条场景聚焦一条链路，不要塞所有接口。
- 每步至少断言 HTTP 状态与业务码；关键步骤断言关键业务字段（`data.access_token exists`、创建的 id 存在、受影响行数 = 1 等）；未授权/拦截场景可按 `failureShape` 断言。
- **清理**：最后用前面提取的 id 删除/关闭测试数据；没有删除接口时说明残留数据与重复执行前的清理方式。
- 场景需要可重复执行：唯一手机号/随机后缀、删除创建的数据、测试环境夹具重置；每次执行前确认环境可用。
- SSE/流式或依赖大模型生成的步骤不放进自动断言场景，或明确只断连接/首包；无须强塞。

## 写入 Apifox

按已有 `apifox-test-scenario` skill 的规则，判断归 design、渲染归脚本：

1. 字段层设计落盘到 `scenarios/design.json`（多场景可另存 `design-<名>.json`），先跑 `node <skill>/scripts/validate.mjs .apifox-agent`（校验变量先后与鉴权注入是否符合 `auth-analysis`）。
2. 渲染器把 design 转成 payload（`test-scenario-update` schema）：
   ```bash
   node <skill>/scripts/gen-scenario-payloads.mjs .apifox-agent [scenarios/design.json ...]   # → tmp/test-scenario-update/scenario-<名>.json
   ```
   - 默认每个步骤渲染为 `bindType="API" + syncMode="MANUAL"` 绑定接口步骤；`step.transport: "customHttp"` 渲染为临时请求步骤——**何时用 customHttp 是判断，归 design**：绑定步骤会按接口定义自动补发全部 query 参数，若含 CLI 不编码的字符（如 RuoYi 的 `params[beginXxx]` 方括号）会被服务器拒绝（见 pitfalls），此时声明 customHttp（渲染器把 query 并入 URL、替换路径参数）。
   - 步骤前置脚本同样走顶层 `scripts` 映射 + `step.preScript`（如场景首步生成唯一时间戳 `biz_ts`）。
   - 逃生舱：`step.raw = { preProcessors/postProcessors }` 原样透传；未知结构响亮失败并打印 offending 步骤。
3. 只用 `node <skill>/scripts/apply-payloads.mjs .apifox-agent --scenarios` 预检，确认后加 `--yes`。元数据创建后立即登记，再写完整步骤。
4. 运行：`apifox test-scenario run <scenarioId> --project <id> -e <envId> [--branch ...] -r "cli,html,json" --out-dir reports`。
5. 更新前用 `test-scenario get <id> --with-case-detail` 核对完整内容。稳定 `id` 对应 `scenarios/applied.json`；省略则使用渲染文件基名，如 `scenario-main`，不要随意更换文件名。


## 5. 重要细节（来自实际踩坑）

- **绑定接口步骤会按接口定义展开参数**：如果 `Authorization`（或你项目的凭证 Header）没有写进 OpenAPI 的接口参数，CLI 展开时会把你在步骤里传的 header 丢掉。`build-openapi.mjs` 已按 `auth-analysis` 给受保护接口补了显式凭证参数，所以先重新 build/同步文档，再写场景。
- 绑定接口步骤可能补齐默认或空字段。后端严格校验时核对请求体或改用 `customHttp`。失败按 `SKILL.md` Phase 5 检查。
- 路径/查询/Header 里的 `{{var}}` 是运行时替换；写在 JSON 字符串里的 `"id": "{{id}}"` 也会被替换（数字字段传字符串时确认后端能否反序列化；必要时用 `customHttp`/前置脚本）。
- 仅在授权环境核对 `probe` 与凭证提取；未测标明推断。提取失败显式报错，不用固定用户 ID 兜底。
- Cookie 鉴权场景要注意 `Path`/`SameSite`/`Secure`/域名；http 测试环境里 `Secure` Cookie 可能不会被发送。

## 完成判据

- `validate.mjs` 通过：所有变量先提取后使用；受保护步骤的凭证注入与 `auth-analysis` 的 `in/name/prefix` 一致。
- Apifox 场景已写好且步骤数与设计一致；回归执行结果（或无法执行的原因）写入 `reports/run-summary.md`，并注明哪些是源码推断未实测。
