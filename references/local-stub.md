# Local Stub · 用户同意时的本地契约桩

只在以下情况使用：用户确认当前没有可运行测试环境/服务，也没有可用测试账号与验证码方案，**并且用户同意用本地契约桩验证流程**（`config.runtime.allowLocalStub=true`）。优先顺序永远是：测试环境 > 用户本地启动服务 > 用户同意后的本地桩。

## 定位

- 本地桩只验证**契约、用例、场景、同步流程**能跑通，不代表真实后端实现正确；报告里必须写"本地桩结果"。
- 不做生产数据模拟，不包含真实密钥；桩里只放公开的测试数据/占位数据。
- 桩属于当前项目的本地夹具，放在 `.apifox-agent/stub/`（建议加入 `.gitignore` 的忽略范围或单独标注），不要污染业务仓库源码。

## 怎么生成

让 Agent 根据已评审的 `spec/openapi.json`、`analysis/auth-analysis.json`、`analysis/field-analysis.json` 生成一个轻量服务（Node 内置 http / Python FastAPI 等均可，优先零额外依赖）：

1. **路由与参数**：按 OpenAPI paths 实现（至少实现要测试/做场景的接口；其余返回 404/未实现要明确）。
2. **请求体校验**：按每个 operation 的字段裁决模拟——不存在的 required、类型/约束不合法按业务失败响应返回；被裁剪掉的内部字段（createTime 等）即使传了也被忽略；这些规则从 `config.openapi.responseEnvelope` 与 `field-analysis` 推导，不要写死某个业务项目。
3. **响应包装**：按 `config.openapi.responseEnvelope`（HTTP 状态、业务码字段、message/data）返回成功/失败（未登录用 `auth-analysis.failureShape` 中的值）。
4. **鉴权模拟（严格按 `auth-analysis`）**：
   - 如果凭证由响应体返回：登录/注册响应里在 `issue.body[].path` 对应的位置返回一个假 token（例如 `stub-token-<userId>`），并保存映射；
   - 如果凭证由 `Set-Cookie` 返回：设置同名 Cookie（可带 HttpOnly/Path 等属性）；
   - 受保护接口按 `guard.credential`（header/cookie/query、名称、前缀）校验：带了凭证头/ Cookie 就只认它，无效返回未登录；没带该位置凭证且项目本身不是 query userId 鉴权就返回未登录。是否兼容旧的 query userId 回退只根据真实源码，不要为了让用例通过而悄悄兜底。
5. **固定测试数据**：在 `stub/README.md` 写明测试账号/初始数据/固定验证码（如有）/重置方式（例如 `POST /__lab/reset`、`GET /__lab/health`）；提供 reset 让每次运行前恢复初始状态。
6. **可启动**：提供启动命令（如 `node .apifox-agent/stub/server.mjs` 或 `python ...`），端口写进 `config.apifox.baseUrl`（如 `http://127.0.0.1:<port>`），同步 Apifox 环境 baseUrls 后执行测试/场景。

## 使用与报告

- 测试与场景跑通后，在 `reports/run-summary.md` 的显著位置写明：**哪部分由本地桩验证、哪部分依赖真实环境**（真实鉴权、验证码、数据库约束、AI/SSE 输出等）。
- 对外（面试/评审）只能声称"本地契约桩上跑通了 xx 条用例/场景流程"，不能声称真实服务通过或测出了线上缺陷。
- 用户后来提供了真实测试环境时，把环境 baseUrl 切到真实服务重跑；按 `failure-triage.md` 重新对齐错误文案/业务码/鉴权细节并更新 `auth-analysis` / `field-analysis`。
- 不要把桩代码、假 token、测试账号写进生产配置或提交到业务仓库（若提交，明确放在 `.apifox-agent/stub/` 并在 README 说明仅测试用）。
