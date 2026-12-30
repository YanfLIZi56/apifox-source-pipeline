# Auth Analysis · 鉴权机制发现（Phase 1 后半，Phase 5/6 的依据）

目标：产出 `analysis/auth-analysis.json`。**不要预设 token 在哪、业务接口怎么带凭证**（`data.access_token`、`Authorization: Bearer` 只是某类项目的常见结果，不是默认值）。所有结论来自源码证据 + 一次允许的正向探测（可选）。

## 1. 源码侧：找"签发"和"校验"两端

### A. 凭证在哪里签发

找登录、注册、手机/邮箱/扫码/第三方登录、刷新 Token、切换 Token 接口，读 Service/Utils：
- token 生成方式：JWT 签名、UUID 会话、Sa-Token、OAuth2、Spring Session、自定义 ticket。
- **写入位置**（可能同时多个）：
  - 响应体：包装类（`Result.data`、`TokenVO`、`map.put("token", …)`）→ 得到 JSONPath，例如 `$.data.access_token`；字段名可能是 `token`/`accessToken`/`access_token`/`jwt`/`ticket`。
  - `Set-Cookie`：Cookie 名、`HttpOnly`、`Path`、`Domain`、`Max-Age`、`SameSite`、`Secure`（读 `CookieUtils`/`ResponseCookie`/`res.cookie`/`set_cookie`/`SetCookie`）。
  - 响应头：`response.setHeader("X-Token", …)` 等 → 响应头名。
  - Refresh Token 常单独放 Cookie 或另一个响应字段。
- 每个来源写进 `issue.body[] / issue.cookies[] / issue.headers[]`，包含 `variable`（建议的变量名）、`path`（响应体 JSONPath）或 `name`（Cookie/Header 名）、`scope`（全局/局部）。变量名带 scheme 前缀避免多套鉴权冲突。

### B. 业务接口在哪里校验、怎么读凭证

按框架找拦截器/过滤器/安全链/中间件/守卫/装饰器：

| 技术栈 | 常见校验实现（要读到的文件） |
|---|---|
| Spring MVC | `HandlerInterceptor#preHandle` + `WebMvcConfigurer#addInterceptors`（注意 `addPathPatterns` / `excludePathPatterns`）；`OncePerRequestFilter` / `FilterRegistrationBean`；Spring Security `SecurityFilterChain`、`@EnableWebSecurity`；Sa-Token `SaInterceptor` / `StpUtil`；Shiro；AOP 切面/自定义注解；`HandlerMethodArgumentResolver`（如 `@CurrentUser`） |
| Spring WebFlux | `WebFilter`、`SecurityWebFilterChain`、`@AuthenticationPrincipal` |
| FastAPI | `Depends(...)` 依赖（`HTTPBearer`、`OAuth2PasswordBearer(tokenUrl=...)`、`APIKeyHeader`、`APIKeyCookie`、自定义依赖）、`@app.middleware("http")`、APIRouter dependencies、`request.cookies`/`request.headers` |
| NestJS | `NestMiddleware`、`CanActivate` Guard、`PassportStrategy`（`ExtractJwt.fromAuthHeaderAsBearerToken` / `fromExtractors` / cookie extractor）、自定义 `createParamDecorator`；`app.useGlobalGuards` / module providers |
| Express | `app.use`/`router.use` 中间件（`req.headers.authorization`、`req.cookies`、`req.query`）、passport-jwt、express-session |
| Go Gin/Echo | `router.Use(AuthMiddleware())`、`c.GetHeader("Authorization")`、`c.Cookie(name)`、`c.Query(name)`；JWT 中间件的 `TokenLookup` 配置（可能在 header/cookie/query） |
| Django/DRF | `DEFAULT_AUTHENTICATION_CLASSES`、authentication class、SessionMiddleware、权限类 |

对每个 scheme 记录：
- `guard.impl`：类/函数名；`guard.evidence`：文件:行。
- `guard.protects` / `guard.public`：路由白名单/匹配模式（全局拦截看起来拦所有路径时，检查白名单与注册方式）。
- `guard.credential`：**位置 `in`（header/cookie/query）、名称 `name`、前缀 `prefix`**。前缀可能是 `Bearer `、`Token `、空串或自定义；名称可能来自配置（如 `jwt.header=Authorization`、`token-name: X-Token`、Sa-Token 配置、Nest 策略名）。读配置 profile（`application-local.yml` 等）确认实际生效值。
- `guard.identity`：校验后如何识别用户（JWT claims userId/uid/sub、session、查库、`UserContext`/`ThreadLocal`）。注意有些项目业务接口仍信任客户端传 `userId` 参数——这是安全观察点，写入 `notes` 并提醒用户，不要因此伪造凭证。
- `failureShape`：未带/无效凭证时返回什么（HTTP 401/403 还是 200 + 业务码；读全局异常处理器/拦截器写入的 JSON/守卫抛出的异常）。测试断言要用它。
- 多个 scheme 并存（如 `/admin/**` 与 `/app/**`、JWT 与 API Key、Web 端 Cookie 与 App 端 Header）→ `schemes[]` 每个独立一条；跨域/多服务同理。
- 网关/反向代理/Nginx/Spring Cloud Gateway 可能剥离或改写 Authorization、换成 `X-User-Id`；在仓库配置里搜 `Authorization`、`X-Token`、`proxy_set_header`、gateway filter。

## 2. 运行侧：一次正向探测（可选但推荐）

前提：用户确认环境是测试环境/本地桩且允许探测（`config.runtime.probeAllowed`）。**绝不对生产环境探测**。

1. 找测试账号：问用户要；如果是注册接口可以用的测试环境，允许 Agent **自己注册一个专用测试账号**（记录账号标识到 `questions.md` 或 config 的非敏感提示，不写密码到报告）。需要验证码/短信/OTP 时先问用户方案：万能验证码、测试环境验证码查询接口、邮件/短信测试箱、OCR 识别脚本；绕不过去就停下问用户，不要硬撞。
2. 发一次正向请求（用测试环境 baseUrl；可手写 curl/脚本或 Apifox debug/test-case），观察并**脱敏**记录到 `auth-analysis.probe`：
   - HTTP 状态、响应体里的 token 路径、`Set-Cookie` 的 name/HttpOnly/Path、响应头名；
   - 用观察到的凭证按 guard 推断的方式调用一个受保护的只读业务接口，确认 2xx/业务成功；
   - 如观察到与源码不一致（token 实际在 Cookie 而不是 body、前缀不同、Header 被网关改名），以实测为准回写 `auth-analysis.json`，记录差异原因并降低/更新 `confidence`。
3. 不允许探测或没有环境时：保留源码推断，`confidence` 标 `medium/low`，`probe.performed=false`，在 `questions.md` 写明"待在测试环境验证登录响应与受保护接口鉴权"。

## 3. 完成判据

- 每个凭证明文/ Cookie/响应头都有 `variable` 名；每个 scheme 有 `guard.credential`（`in/name/prefix`）与 `evidence`。
- 每个受保护接口在 `inventory.endpoints[].authSchemeId` 填了对应 scheme，公开/鉴权入口填 `null`。
- 存在探测时写清 observed（脱敏）与 businessProbe 结果；无探测时标明置信度与待验证项。
- 没有把"Bearer Header"或固定字段名当成默认假设；换任何鉴权方式同上流程。
