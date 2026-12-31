# apifox-source-pipeline

> 从源码出发，让 AI Agent 把接口精确写进 Apifox 的 Agent Skill。
> An agent skill that turns source code into precise, field-level Apifox API docs, tests, and multi-step scenarios.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

中文 | [English](README.en.md)

`apifox-source-pipeline` 是一个面向 AI 编程 Agent（OpenCode / Claude Code / Codex 等支持 `SKILL.md` 的 agent）的可复用 skill：**Agent 读源码做语义分析，通用脚本只做校验/编译/同步**，把项目的接口文档、单接口测试用例、多步业务场景写入 Apifox，并支持基于 Git + OpenAPI diff 的增量同步。

它和「直接让 Apifox 插件扫一遍」最大的区别：**请求体按接口裁剪字段**——复杂 DTO 里哪些字段属于这个接口、哪些是服务端自动填充的内部分（`createTime`、`delAt` 等）、每个字段的类型/可空/必填/约束/示例，都从源码证据得出并写入 OpenAPI。

## 能力

- **字段级接口文档**：按 operation 分析 Controller → Service → Mapper/XML/SQL → Entity；复杂嵌套对象/数组对象递归裁剪；每个结论有 `file:line` 证据
- **token 友好的差分机制**：同构模块先深读一个代表再差分阅读（相似性闸门保正确性）；分析产物支持差分表示（操作字段继承模型定义、样板排除 `exclusionDefaults` 声明一次），校验器按解析视图检查、编译产物与绝对式逐字节等价
- **描述分层**：证据留工作区、项目级约定写一次、接口和字段只写特有行为，见 `SKILL.md` Phase 2。
- **源码增量复核**：`source-impact.mjs` 比较 Git 工作树与上次复核的内容指纹。`partial` 时优先读 `tmp/source-focus.json` 的局部分析和变化文件。按相对路径记录证据，公共业务依赖补入接口的 `dependencies`。检查新增路由，证据不明时全量复核；完成复核和校验后才加 `--record`。
- **幂等写入**：`apply-payloads.mjs` 是用例与场景唯一写入口。按设计 ID 维护 `applied.json`，无 `--yes` 只预检，确认后才执行；中断收养见 `references/apifox-cli.md`。
- **契约正确的 OpenAPI**：内联请求体 schema、`required`、`nullable`、`description`、`constraints`、`example`、响应包装、鉴权 scheme；MyBatis/生成式代码先扫 DDL（NOT NULL 无默认列 = 硬必填）
- **鉴权机制发现**：不预设 token 在哪——读签发代码与拦截器/Filter/Guard/中间件，确定凭证在响应体 / `Set-Cookie` / 响应头，以及业务接口在 Header / Cookie / Query 怎么带（名称、前缀），支持一次受控的正向探测验证
- **单接口测试用例**：按业务语义设计正向、负向、边界值、安全性（越权/IDOR）、幂等性、状态流转等用例，写入 Apifox 并执行
- **多步业务场景**：登录 → 提取凭证到变量（全局/局部）→ 按 guard 要求注入 → 链路 id 传递（path/body）→ 清理步骤；方括号参数等 CLI 编码缺陷场景走 `customHttp` 传输
- **增量接口文档同步 + drift 防护**：首次全量导入并记录 `firstSync`；之后基于 Git 提交 + 契约 diff 生成变更报告，用户确认后只增量导入变更接口、按 id 删除被删接口；导入后自动对齐环境 baseUrls 与 endpoint serverId。**人工修改防护**：每次增量前对「云端导出 / 上次同步后云端快照 / 本次规范化期望」三方六态比对，人工修改/冲突的接口跳过并报告（`--force-drift` 放行、`--drift-check` 全量审计零写入、`pendingDrift` 防快照吸收后静默覆盖），中断重跑自动判 already-written 不重复写入；确认摘要固定打印目标项目名/分支/云端接口数/快照接口数四值拦截写错目标。规范化清单经 `tests/roundtrip.mjs` 对真实云端往返验证（CLI 升级后重跑），剥离字段即检测盲区、显式文档化
- **踩坑手册**：AI 写入权限与 AI 分支、模块级 baseUrl `http:///`、endpoint serverId 为空、CLI 方括号参数未编码、Windows 控制台编码连环坑等 32 条
- **多语言适配**：参考文档覆盖 Spring Boot / FastAPI / NestJS / Express / Go Gin 等；Agent 直接读源码，不依赖固定扫描器
- **零第三方依赖的通用辅助脚本**：校验器、OpenAPI 编译器、契约 diff、同步门禁、用例/场景 payload 渲染器（跨平台调用 Apifox CLI，兼容 Windows `.cmd` shim 与带空格/中文路径）

## 工作方式

```
源码 (Spring Boot / FastAPI / NestJS / Go ...)
   │  Agent 读代码（Controller/Service/Mapper/拦截器/DTO）
   ▼
.apifox-agent/analysis/    inventory.json · auth-analysis.json · field-analysis.json
   │  scripts/validate.mjs + build-openapi.mjs（通用校验/编译，无项目硬编码）
   ▼
.apifox-agent/spec/openapi.json
   │  scripts/sync-apifox.mjs（首次全量；之后 Git + diff → 变更报告 → 用户确认 → 增量 + 删除接口）
   ▼
Apifox（接口文档）
   │  Agent 设计 tests/design.json、scenarios/design.json
   ▼
Apifox 单接口测试用例 + 多步场景用例 → 执行 → reports/
```

### Agent 与脚本的分工

| 角色 | 负责 |
|---|---|
| **Agent** | 读源码与调用链、判断字段去留与必填/可空、发现鉴权位置、设计测试与场景（写 design）、失败分诊、需要时向用户提问 |
| **通用脚本** (`scripts/`) | JSON Schema/交叉引用/变量依赖校验、差分解析（继承 + 默认排除）、把分析产物编译为 OpenAPI、OpenAPI diff、首次/增量同步状态机与确认门、**design → Apifox payload 的机械渲染**（用例/场景） |
| **已有 Apifox skills**（可选） | CLI 命令与权限细节；没有时按 `references/apifox-cli.md` 与 `apifox --help` |

判断与渲染的边界：测哪些接口、断言什么、用哪种凭证、哪步走 `customHttp`，全部由 Agent 写进 design 文件；渲染器只做无判断转换（查表、字段名换算、结构化），遇到未知结构**响亮失败**并打印 offending 条目，绝不静默降级。脚本不含任何项目常量（无固定路径、无固定 projectId、无固定 token 位置）。校验不过或脚本覆盖不了时，Skill 要求 Agent 回到真实源码/响应并向用户提问，而不是绕过校验。

## 安装

```bash
# 用户级安装（所有项目可用）
git clone <this repo> ~/.agents/skills/apifox-source-pipeline
# 或直接把本目录复制到你的 agent 的 skills 目录，例如：
# Windows:  C:\Users\<you>\.agents\skills\apifox-source-pipeline
# Claude Code: ~/.claude/skills/apifox-source-pipeline
```

依赖：

- Node.js ≥ 18（`node --test`/ESM 使用的语法；脚本零第三方依赖）
- [Apifox CLI](https://apifox.com/) 已登录（`apifox --version`）
- Git（源码仓库有提交历史时增量同步更准确；无 Git 也能用，会询问用户确认）
- 可选但推荐：同环境已安装 Apifox 官方原子 skills（`apifox-cli`、`apifox-test-case`、`apifox-test-scenario`、`apifox-branch` 等）

验证脚本能力（不访问网络/云端）：

```bash
cd ~/.agents/skills/apifox-source-pipeline
node tests/selftest.mjs
```

## 使用

安装后直接向 Agent 提问即可触发，例如：

- “把当前项目的业务接口写进 Apifox，复杂 DTO 请求体要按接口裁剪字段，标明必填/可空/说明，登录注册接口也带上”
- “给订单模块生成接口测试用例，包含越权、幂等和边界，写入 Apifox 并跑一遍”
- “写一个注册→下单→查单的多步场景，token 从登录响应里取”
- “我改了接口，检查一下变更并增量同步到 Apifox”

Agent 会按 `SKILL.md` 的阶段执行：预检与范围确认 → 源码/鉴权分析 → 字段裁决 → 校验与评审 → 同步 Apifox → 单接口用例 → 多步场景 → 收尾报告。所有产物在目标项目的 `.apifox-agent/` 目录下，可按需提交 Git（模板 `.gitignore` 见 `assets/workspace.gitignore`）。

### 辅助脚本速查

所有脚本位置：`<skill>/scripts/`，工作区参数默认 `.apifox-agent`。

```bash
node scripts/validate.mjs .apifox-agent                              # 校验分析/测试/场景产物（支持差分表示）
node scripts/build-openapi.mjs .apifox-agent                         # 分析产物 -> spec/openapi.json
node scripts/openapi-diff.mjs old.json new.json [--json]            # 契约 diff（--fail-on-breaking）
node scripts/sync-apifox.mjs .apifox-agent                           # 交互式同步（首次全量/之后增量；自动对齐 baseUrl/serverId）
node scripts/sync-apifox.mjs .apifox-agent --plan-only               # 只分析，不写云端
node scripts/sync-apifox.mjs .apifox-agent --yes                     # 已审阅，确认执行
node scripts/sync-apifox.mjs .apifox-agent --assume-changed --yes    # 无新提交/无 Git 但确认改过接口
node scripts/gen-case-payloads.mjs .apifox-agent                     # tests/design.json -> test-case-create payload
node scripts/gen-scenario-payloads.mjs .apifox-agent [design 文件…]   # 场景 design -> test-scenario-update payload
node scripts/apply-payloads.mjs .apifox-agent --cases --scenarios     # 只选需要的类型，确认后加 --yes
node scripts/source-impact.mjs .apifox-agent                        # 已复核后加 --record
node tests/benchmark.mjs                                           # 追加本地 js-tiktoken 包目录可按 o200k_base 分词
node tests/cli-schema.mjs                                          # 本机 CLI 校验六类写入格式，所有远端操作使用模拟
node tests/selftest.mjs                                              # 离线自测（不访问网络/云端）
```

## Skill 结构

```
apifox-source-pipeline/
├─ SKILL.md                      # 入口：入口路由、8 个阶段、完成判据、红线、token 纪律
├─ references/
│  ├─ source-analysis.md         # 源码侦察（同构模块差分阅读 + 相似性闸门）与 inventory 契约
│  ├─ auth-analysis.md           # 鉴权发现：签发位置、guard 位置、探测与置信度
│  ├─ dto-field-analysis.md      # 按 operation 的请求体字段裁决（DDL 优先、差分写法、必填/可空/排除）
│  ├─ openapi-contract.md        # 编译、评审与 OpenAPI 3.0 约定
│  ├─ incremental-sync.md        # 首次全量 + Git/diff + 确认后的增量同步
│  ├─ test-design.md             # 结合业务语义的单接口测试设计
│  ├─ scenario-design.md         # 多步场景 + 动态变量 + 鉴权注入 + customHttp 传输
│  ├─ local-stub.md              # 用户同意时的本地契约桩
│  ├─ pitfalls.md                # 32 条实战坑（含 Windows 控制台编码处理）
│  └─ apifox-cli.md              # CLI、执行器恢复和 payload 结构速查
├─ schemas/                      # config / inventory / auth-analysis / field-analysis / test-design / scenario-design
├─ scripts/                      # 校验/编译/diff/同步 + 用例与场景 payload 渲染器（零依赖）
├─ assets/                       # config 模板、workspace .gitignore
├─ tests/                        # 离线 selftest + mock CLI + fixture 工作区（含差分格式与渲染器用例）
├─ README.md / README.en.md / LICENSE (MIT)
```

## 设计原则

- **源码是事实来源**：路径、参数、字段、鉴权位置来自代码/探测证据，不靠模型记忆或字段名黑名单；每个结论带证据。
- **Agent 做语义判断，脚本做确定性工作**：校验/编译/diff/同步/渲染由脚本保证一致性，语义分析由 Agent 按项目实际情况完成；渲染器不做任何写入判断，遇未知结构响亮失败。
- **token 是成本**：同构模块差分阅读（便宜地验证相似而不是假设相似）、分析产物差分表示、CLI 大输出落盘后 grep 关键行、描述只写特有行为——语义判断的预算优先。
- **写云端必须确认**：首次/增量写入前给出摘要；删除接口、覆盖资源、合并分支要单独确认；遇 AI 权限拦截让用户选直接编辑或 AI 分支。
- **可恢复**：工作区产物即状态；同步失败不推进基线；换项目/分支用新工作区，避免状态串用。
- **不碰生产、不泄密**：登录探测只用于用户确认的测试环境；不记录真实 token/密码/隐私示例。
- **脚本是辅助不是限制**：覆盖不了的场景允许 Agent 回到真实源码/响应，必要时向用户提问。

## 已知边界

- 这是给 **AI Agent** 用的 skill，不是“无模型自动跑”的 CLI 工具；语义分析质量取决于 Agent。`scripts/` 只保证结构/一致性/同步状态，不代替业务判断。
- `sync-apifox.mjs` 的首次/增量/环境同步/删除接口路径已用 mock CLI 离线自测；真实云端 API 仍需有效的 Apifox 环境与权限。
- 复杂鉴权（多因素、CSRF、验证码/OTP、一次性 token）需要用户提供测试环境或验证方案；没有可运行环境时场景/测试只能基于源码推断并标注待验证。
- 内联请求体 schema 采用 OpenAPI 3.0.3；`oneOf/anyOf`、GraphQL、WebSocket 等复杂契约需要人工/Agent 在 `spec/openapi.json` 补充。

## 贡献

欢迎提 issue / PR 补充新的框架适配经验、CLI 行为变化与踩坑案例。提交前请运行 `node tests/selftest.mjs`；文档保持“中文为主、字段与关键词英文”。

## License

[MIT](LICENSE) © 2026 羊离子(YanfLIZi56)
