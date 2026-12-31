---
name: apifox-source-pipeline
description: 从项目源码生成字段级 OpenAPI、同步 Apifox、分析接口变更和人工漂移，设计执行单接口用例或多步场景。不用于无源码的新 API 设计或普通编码。
metadata:
  requires:
    bins: ["apifox", "git", "node"]
  cliHelp: "apifox --help"
---

# Apifox Source Pipeline

从项目根执行 `node <skill>/scripts/<脚本>.mjs .apifox-agent [参数]`。`<skill>` 为本文件目录。下文工作路径相对 `.apifox-agent/`，参考文档按需读 `<skill>/references/<名称>.md`。只取命中项、差异和异常，不整读导出、历史、schema 或报告。

### Phase 0 · 范围与授权

查 `config.json`、`sync/sync-state.json` 的目标和进度、`analysis/questions.md`。初始化用 `assets/config.template.json` 和 `assets/workspace.gitignore`。只问影响当前任务的缺口（每次最多五项，附建议）：范围、项目与分支、测试环境与数据、探测写入清理权限、脱敏上传许可。记录决定和待核实项。

**不碰生产，不泄露凭证**。未授权只离线。云端先核 CLI 版本、登录、项目名/ID、分支、环境和权限。写前确认对象和影响；覆盖、删除、收养、建分支或合并另行确认。不得绕过校验、状态和登记表。

### 按意图选路

- 源码生成文档：1–3；同步再做 4。全流程追加 5–6。只审计直达 4；只补测试直达 5 或 6，缺什么补什么，不自动同步。
- 增量：先 `source-impact`。`hit` 复用已复核分析；`partial` 只读 `tmp/source-focus.json`，核对变化文件的**全部路由**、新增调用方和共享依赖，按需重做 1–3。`full`、错误或证据不足全量复核。缓存不推断调用图，另查用户指出的变化、忽略文件、外部依赖和运行配置。仅做影响分析不写云端。

### Phase 1–3 · 源码与编译

1. 读 `source-analysis`、`auth-analysis`。核实路由、模型、响应及签发与守卫；证据用源码根相对路径加行号，遗漏依赖补进 `dependencies`。
2. 有请求体读 `dto-field-analysis`，逐接口裁决嵌套字段，不猜必填。描述过代码库主人测试（值得提醒吗）和同框架迁移测试（是否套话）；共性上提，保留单位、默认值和副作用，证据不上云。
3. 按 `openapi-contract` 运行 `validate` → `build-openapi`，核实源码与产物一致后才 `source-impact --record`。

### Phase 4 · 同步

读 `incremental-sync`。`sync-apifox --drift-check` 只审计；同步先 `sync-apifox --plan-only`，核对目标、云端与快照数量、破坏性变化和人工修改。获批才 `--yes`，异常确认值只能取本轮计划末行。回读映射、快照、`pendingDrift` 及测试影响。

### Phase 5 · 单接口用例

读 `test-design`。用例与场景唯一写入口是 `apply-payloads.mjs`。先校验、生成、预检，获批再写，按登记 ID 在授权测试环境执行。无环境经同意读 `local-stub`。

失败保留原断言，依次查环境/配置、夹具/数据、用例/断言、鉴权机制判断错误、契约/文档不一致、真实缺陷。`reports/run-summary.md` 按步骤记录脱敏证据、根因或待查、处理与复测结果。

### Phase 6 · 多步场景

读 `scenario-design`，按实际鉴权签发和守卫配置提取与注入，先提取后使用。执行与分诊同阶段 5。

### Phase 7 · 交接

区分实测、桩和推断；报告写入、跳过、失败、未覆盖、残留与下一步。疑难查 `pitfalls` 或 `apifox-cli`。默认不生成 CI 或定时任务。
