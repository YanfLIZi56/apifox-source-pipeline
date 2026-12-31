---
name: apifox-source-pipeline
description: 从源码生成字段级 OpenAPI，分析鉴权，审计 Apifox 人工漂移，设计并执行测试。适用于把项目接口写到 Apifox、补接口文档、分析复杂 DTO 请求体字段、生成接口测试用例、做多步场景用例、增量同步接口文档、分析接口变更影响。不用于无源码的新 API 设计或普通编码。
metadata:
  requires:
    bins: ["apifox", "git", "node"]
  cliHelp: "apifox --help"
---

# Apifox Source Pipeline

从项目根执行 `node <skill>/scripts/<脚本>.mjs .apifox-agent [参数]`。`<skill>` 为本文件目录。下文工作路径相对 `.apifox-agent/`，参考文档按需读 `<skill>/references/<名称>.md`。只取命中项、差异和异常，不整读导出、历史、schema 或报告。

### 按意图选路

从阶段 0 开始，按任务选阶段，最后做 7。所选阶段未达完成判据，停止后续操作并报告缺口。

- 源码生成文档：1–3；同步再做 4。全流程追加 5–6。只审计直达 4；只补测试直达 5 或 6，缺什么补什么，不自动同步。
- 增量：先 `source-impact`。`hit` 复用已复核分析；`partial` 只读 `tmp/source-focus.json`，核对变化文件的**全部路由**、新增调用方和共享依赖，按需重做 1–3。`full`、错误或证据不足全量复核。缓存不推断调用图，另查用户指出的变化、忽略文件、外部依赖和运行配置。仅做影响分析不写云端。

### Phase 0 · 范围与授权

查 `config.json`、`sync/sync-state.json` 和 `analysis/questions.md`。初始化用 `assets/config.template.json` 和 `assets/workspace.gitignore`。只问影响任务的缺口（每次最多五项，附建议）：范围、目标、测试数据、探测与写入清理权限、脱敏上传许可。

**不碰生产，不泄露凭证**。真实 token、Cookie、密码、密钥不得写入工作区、日志、报告或聊天。示例用占位符；探测结果脱敏，凭证只记录位置、字段名和 Cookie 名。

未授权只离线。上云先核 CLI 版本、登录、项目名/ID、分支、环境和权限。写前确认对象和影响；覆盖、删除、收养、建分支或合并另行确认。不得绕过校验、状态和登记表。

完成判据：范围和授权已记入 `config.json`，待核实项已列入 `analysis/questions.md`。

### Phase 1 · 路由与鉴权

读 `source-analysis`、`auth-analysis`。核实参数、模型和响应；证据用源码根相对路径加行号，遗漏依赖补进 `dependencies`。

完成判据：范围内路由全部入清单，每条有公开依据或 `authSchemeId`，签发位置和守卫校验均有源码证据。

### Phase 2 · 字段裁决

有请求体读 `dto-field-analysis`，按接口逐层裁决，不猜必填。描述回答两个问题：

- 代码库主人测试：哪些行为值得提醒熟悉项目的人？写清单位、默认值和副作用。
- 同框架迁移测试：原句搬到同框架的其他项目也成立吗？删掉通用套话，共性只写一次。证据不上云。

完成判据：解析继承和默认排除后，每个字段（含嵌套）恰有一个去向：保留（`fields`）或排除（`excluded`）。每项结论都有证据，`validate` 退出码为 0。

### Phase 3 · 编译评审

按 `openapi-contract` 运行 `build-openapi`。报告覆盖和未决项。

完成判据：`spec/openapi.json` 的路由、字段、鉴权和响应与源码一致，复核通过后才可 `source-impact --record`。

### Phase 4 · 同步

读 `incremental-sync`。只审计用 `sync-apifox --drift-check`。同步先运行 `sync-apifox --plan-only`，核对目标、云端与快照数量、破坏性变化和人工修改。用户批准后才加 `--yes`。若本轮 `--plan-only` 输出末行有 `--confirm-risk=` 参数，须单独确认风险后原样追加；没有就不传，不自填或复用旧值。

完成判据：审计注明导出时间和快照来源；写入后回读核对云端、映射、快照和 `pendingDrift`，报告跳过项及测试影响。

### Phase 5 · 单接口用例

读 `test-design`。用例与场景唯一写入口是 `apply-payloads.mjs`。先校验、生成、预检，获批再写，按登记 ID 在授权测试环境执行。无环境经同意读 `local-stub`。

失败保留原断言，依次查环境/配置、夹具/数据、用例/断言、鉴权机制判断错误、契约/文档不一致、真实缺陷。按步骤记录脱敏证据、根因或待查、处理与复测结果。

完成判据：`validate` 通过，每条用例有输入、断言和依据；`reports/run-summary.md` 逐项列出结果或跳过原因。

### Phase 6 · 多步场景

读 `scenario-design`。按 `issue` 提取凭证，按各步 `guard.credential` 注入。写入、执行与分诊同阶段 5。

完成判据：`validate` 通过，变量先提取后使用，凭证注入符合守卫要求；写入后步骤数与设计一致，逐步报告结果或未执行原因。

### Phase 7 · 交接

疑难查 `pitfalls` 或 `apifox-cli`。默认不生成 CI 或定时任务。

完成判据：报告区分实测、本地桩和源码推断，列清写入、跳过、失败、未覆盖、残留与下一步。
