# Phase 1 · 鉴权证据

写 `analysis/auth-analysis.json`。从签发代码和业务守卫两端交叉核实，不从登录接口名、旧文档或模板推测凭证位置。按客户端、服务与权限域区分 `schemes[]`，例如管理端和用户端。每个方案给稳定 `id`、`name`、`confidence`、`evidence`，证据用相对路径和行号。

## 从签发到使用

1. `issuedBy[]` 列实际签发的 operationKey，检查登录、注册、刷新、切换身份等路径。沿返回类、序列化与响应写入找到 `issue` 的三个数组，未使用的填 `[]`。
2. `body[]` 写响应体 JSONPath `path`；`cookies[]` 和 `headers[]` 写实际 `name`。Cookie 另核对 `httpOnly`、`pathAttr`、域、期限、SameSite、Secure。每项给带方案前缀的 `variable`、`scope`（`local` 或 `globals`）。刷新和访问凭证不能混用。
3. 找守卫**注册处和实现**，按实际环境核对生效顺序、白名单、方法级权限及网关改写。`guard` 填 `impl`、`protects[]`、`public[]`、`identity`、`evidence[]`。身份由服务端注入时，不把内部用户标识列为必传字段。
4. `guard.credential` 记录客户端实际发送的 `in`（header/cookie/query）、`name`、`prefix`（含尾空格，无则 `""`）。多个签发变量时显式写 `valueTemplate`，如 `{{app_access}}`，否则编译器可能选到第一个变量。只写占位符。
5. 从异常处理器或守卫返回值提取 `failureShape`：`httpStatus`、`businessCodePath`、`unauthorizedValues`、消息。区分 HTTP 401/403 与 HTTP 200 内的业务错误，注意字符串和数字。

| 技术栈 | 检查位置 |
|---|---|
| Spring | SecurityFilterChain、过滤器、拦截器注册和排除、Sa-Token、Shiro、AOP、参数解析器；WebFlux 查 WebFilter 和 SecurityWebFilterChain |
| FastAPI | app/router/方法的 Depends、middleware、HTTPBearer、OAuth2、APIKey 和自定义依赖 |
| NestJS / Express | Global Guard、CanActivate、Passport 提取器、app/router.use、session 与中间件顺序 |
| Gin / Echo | 分组 Use、中间件 TokenLookup、Header/Cookie/Query 配置 |
| Django / DRF | 全局及视图 authentication、SessionMiddleware、权限类 |

逐条对照 `inventory.endpoints`：受保护操作引用对应 `authSchemeId`，确实公开才写 `null`。签发入口也可能受保护。若一个操作必须组合多个方案或可任选其一，当前单 ID 无法无损表达，列为待确认，不随意取一个。

## 验证边界

仅在获准、`config.runtime.probeAllowed` 且明确是测试环境时，用授权测试账号走一次正常流程并检查一条受保护的只读业务响应。注册另需许可；缺账号、验证码测试方案或授权则停止探测。

`probe` 仅写 `performed`、脱敏 `observed`（状态、路径、名称、属性）和 `businessProbe` 结果，不落凭证值。核对业务成功而非仅 HTTP 2xx。与源码不符时区分部署版本、配置和网关差异，标明观察范围；桩不证明真实服务行为。未测写 `performed: false`、`confidence: medium/low`，在 `analysis/questions.md` 记录待核实项。
