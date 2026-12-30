# Test Design · 单接口测试用例（Phase 5）

目标：产出 `tests/design.json`（语义层），再按 Apifox `test-case-create` schema 写入 Apifox 并执行。
**用例来自业务语义分析，不是每个接口机械 1 正 1 负。**

## 范围

- 先按 `config.scope` 和用户确认的业务模块/路径；框架自带接口不做测试，但登录/注册/验证码/刷新 Token 等鉴权接口保留在**接口文档**中，用于测试夹具或多步场景。
- 对每个范围内的接口判断它需要哪些类型的用例：
  - **正向**：核心成功路径；有多种业务分支就写多条（不同角色、不同支付/状态入口、不同参数组合、不同可选字段）。
  - **负向**：必填缺失、字段类型/格式错误、枚举越界、长度/范围越界归到 boundary；业务规则拒绝（余额不足、状态不允许、重复操作…）。
  - **边界值**：空字符串、最小/最大长度、0/1/最大值、空数组、刚好满足/差一点。
  - **安全性**：无凭证、无效/过期/错误前缀凭证、普通用户访问管理接口（垂直越权）、A 用户访问 B 的资源（水平越权/IDOR）、批量赋值/敏感字段回显、注入类输入；未授权断言用 `auth-analysis.failureShape`。
  - **幂等性 / 重复提交**：支付、退款、确认、删除、唯一键写入、带幂等键的接口、消息消费——测重复调用是否返回一致结果/不重复写。
  - **状态流转**：草稿→提交→审核→完成等非法跳转、重复流转、逆向操作。
  - **并发/时序**：库存扣减、抢券、重复提交等有并发语义且用户需要时（不要盲目给所有接口加并发）。
  - **数据一致性**：写后查、列表过滤、缓存/异步任务最终一致（说明等待/重试方式）。
- 接口很简单（如纯字典查询）不必凑负向/安全用例；复杂接口按需多条。
- **跳过项**写进 `skipped[]` 并说明原因：SSE/流式、依赖大模型生成结果、验证码/短信登录、文件/第三方回调等不确定接口。用户给出验证方案（万能验证码、验证码查询接口、OCR 脚本、固定测试桩）时可以纳入；否则明确跳过，不要用虚构断言强行覆盖。

## 鉴权与夹具

- 受保护接口的单接口用例：按 `auth-analysis.json` 决定凭证方式。可以是：
  - 在测试环境/桩里预先获取的测试 Token/ Cookie，存入环境变量或 `tests/design.json.variables`（不写真实密码/密钥进文件）；
  - 用 Apifox 前置脚本/夹具先登录（能动态获取就用它，避免 Token 过期）；
  - 依赖登录链路的接口放进多步场景（Phase 6）。
- 绝不写死某个项目的 `userId` 查询参数当作鉴权，除非 `auth-analysis` 明确说明它就是该项目的鉴权机制；源码明确校验了凭证的，安全用例要测缺/错凭证。
- 用例互相独立、可重复执行：会写数据的用例用独立测试数据（随机手机号/唯一后缀/专用测试账号），写明 `fixtures` 与 `cleanup`；每次运行前重置/清理由测试环境或桩提供；没有环境时按 `preflight` 的本地桩约定准备。
- 测试数据/账号：优先用户提供；注册可用时可自注册专用账号；验证码/短信绕不过就列入 `questions.md` 问用户。

## 断言规则

每条用例：
- 至少断言 HTTP 状态（按 `auth-analysis.failureShape` / 接口实际情况；不是所有系统都用 4xx）和业务码（如 `$.code == 0`，以 `config.openapi.responseEnvelope` 或源码为准）。
- 正向：至少断言一个关键业务字段（`$.data.id exists`、`$.data.status == xxx`、token 字段存在等），而不只是 `code==0`；列表类断总数/包含关系。
- 负向：断言业务码 + 稳定文案/错误码（文案不稳定就只断 code 或错误标识）。
- 安全：缺凭证/错凭证/越权/IDOR 按 `failureShape` 或业务表现断言未授权或"不存在/无权限"。
- 幂等/状态：断重复提交后数据/状态不变、返回同一业务对象、非法流转被拒绝。
- 每条断言有 `rationale` / `sourceEvidence`（来自源码规则或字段分析），不要写"为了通过"的弱断言。

## 输出格式（`tests/design.json`）

```json
{
  "generatedAt": "2026-...",
  "variables": [{ "name": "app_token", "value": "fixture-token", "note": "由测试环境/前置步骤提供" }],
  "skipped": [{ "operation": "GET /reports/stream", "reason": "SSE 流式响应，不做普通 JSON 断言" }],
  "testCases": [
    {
      "id": "login-ok",
      "name": "账号登录-密码正确返回令牌",
      "operation": "POST /login/account",
      "category": "positive",
      "intents": ["happy-path", "auth"],
      "request": { "body": { "account": "demo", "password": "******" } },
      "extract": [{ "variable": "login_token", "subject": "responseJson", "expression": "$.data.access_token" }],
      "expect": { "httpStatus": 200, "assertions": [
        { "subject": "responseJson", "path": "$.code", "comparison": "equal", "value": "0" },
        { "subject": "responseJson", "path": "$.data.access_token", "comparison": "exists" }
      ]},
      "rationale": "登录成功签发访问令牌（源码 AuthServiceImpl#login）",
      "sourceEvidence": ["src/.../AuthController.java:20"]
    }
  ]
}
```

- 模板变量 `{{name}}` 必须在顶层 `variables` 或本用例 `extract` 中声明，`validate.mjs` 会检查。
- `category` 对应 Apifox 分类：`positive→正向`、`negative→负向`、`boundary→边界值`、`security→安全性`、`other→其他`；`intents` 记录更细的测试类型（idempotency、state-transition、data-isolation 等）。分类 ID 从 `config.apifox.categories` 取（由 `apifox test-case category --project <id>` 获取）。

## 转成 Apifox 并执行

1. 渲染器负责机械转换，判断全部留在 design（渲染器不是决策器）：
   ```bash
   node <skill>/scripts/gen-case-payloads.mjs .apifox-agent            # tests/design.json → tmp/test-case-create/*.json
   ```
   - `categoryId` 从 `config.apifox.categories` 查表——缺哪个分类 ID 脚本会响亮失败并提示先 `apifox test-case category --project <id>`；`apiDetailId` 从 `spec/endpoint-map.json` 查表。
   - 受保护用例的前置登录等脚本在 design 里声明：顶层 `scripts` 映射 + 用例 `preScript: "<映射键或内联脚本文本>"`——用哪种凭证、怎么取，是判断，归 design。
   - 逃生舱：用例 `raw: { preProcessors/postProcessors }` 原样透传（脚本不认识的 processor 写这里）；脚本遇到未知结构**响亮失败**并打印 offending 条目，绝不静默降级——修 design 或为该条手写 payload。
2. 逐个 payload 先 `apifox cli-schema validate test-case-create --file ...`，再 create/update（`apiDetailId`/`categoryId` 已由渲染器填好）。同名用例先查再 update/create（先 `test-case list`）；不要重复创建。写入前确认一次。
3. 运行：`apifox test-case run <id> --project <id> -e <env> [--branch ...] -r "cli,html,json"`；实际环境区分真实测试环境与本地桩；报告写入 `reports/`。
4. 失败按 `references/failure-triage.md` 处理；需要调整断言时说明原因并让用户知道。


## 完成判据

- `validate.mjs` 对 `tests/design.json` 通过；每条用例有输入、期望、依据；跳过项有原因。
- 用例已写入 Apifox 并可执行；`reports/run-summary.md` 记录总数、分类、通过/失败、失败原因与未覆盖项。
