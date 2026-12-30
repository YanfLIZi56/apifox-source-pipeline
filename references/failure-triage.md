# Failure Triage · 失败分诊

失败报告先定位层级，**不要为了让用例变绿而直接删断言或放宽比较**。按下面顺序判断，并把证据写进 `reports/run-summary.md`。

| 分类 | 典型现象 | 判断与处理 |
|---|---|---|
| 1. 环境/配置 | `Invalid URI "http:///..."`、`ECONNREFUSED`、401/403 全挂、超时、baseUrl 是 `.your-api-server.com` | 检查 Apifox 环境 baseUrl、是否带 `-e <envId>`、模块级 server id 是否也配了 baseUrl（见 pitfalls）；确认测试服务/stub 已启动、端口正确；脚本/依赖问题看完整 CLI stdout/stderr |
| 2. 夹具/数据 | 测试账号不存在/被锁、注册手机号已存在、依赖的 id 被删、重复跑第二次失败、验证码过期 | 检查前置数据、重置桩（如有 `/__lab/reset`）、使用随机/唯一测试数据与清理步骤；检查登录账号密码/验证码方案是否仍有效 |
| 3. 用例/断言 | 参数名写错、JSONPath 写错（`$.data.token` vs `$.data.accessToken`）、类型比较（数字/字符串）、过期或写死的 token、缺少 header/前缀 | 对照请求设计、实际响应体/响应头/Set-Cookie 修正用例；模板变量是否声明且在前步骤提取；确认断言写的是该接口的返回结构 |
| 4. 鉴权机制判断错误 | 业务接口全部返回未登录/无权限，或登录成功但 token 提取不到（提取为 null / 空） | 回到源码：重读签发代码（响应体/Cookie/响应头）和 guard（header/cookie/query、名称、前缀、白名单），重做一次正向登录探测；更新 `analysis/auth-analysis.json`，重跑 validate/build/同步接口文档，再重写场景/测试的提取与注入 |
| 5. 契约/文档不一致 | 实际返回字段/类型与 OpenAPI 不符、错误码/HTTP 状态和文档不一样、接口已改但文档没同步 | 对比 `spec/openapi.json` 与源码/实际响应；修复分析产物或源码差异；若是接口变更，走增量同步修正文档并更新受影响用例 |
| 6. 真实缺陷 | 满足前置条件、断言符合契约，仍稳定失败；边界/安全/幂等场景暴露越权或重复提交问题 | 记录完整请求/响应（脱敏）、复现步骤、预期/实际；报告给用户，不要自行弱化断言或掩盖；用户确认后修复代码再重跑 |

## 看什么

- Apifox CLI 报告 JSON / HTML：失败步骤、错误类型（`AssertionError`、`Error`、`TypeError`）、实际响应摘要。
- 契约桩控制台日志（如使用本地桩）：请求方法/路径/状态码。
- `analysis/auth-analysis.json` 的 `probe` 与 `failureShape`；`tests/design.json` / `scenarios/design.json` 的请求、断言与变量。
- `apifox-cli-checkup` skill 的 5 件事（登录/分支/环境/页面是否可见/版本）。

## 输出（写进 `reports/run-summary.md`）

每条失败：用例/步骤名 → 分类 → 证据（错误信息/日志关键行）→ 根因 → 处理（改配置/改夹具/改用例/改文档/提缺陷）→ 是否需要用户确认。最后汇总通过/失败数与未覆盖项。

**复测原则**：修完用例/环境后重跑受影响的用例；真实缺陷要保留证据，不要靠跳过或删用例"清零失败"。
