# Apifox CLI Map（能力地图）

本 skill 的脚本只覆盖同步门禁；资源写入（test-case、test-scenario、branch 等）按已有 `apifox-*` skills 执行。本文件只是速查地图，**一切以当前 CLI 的 `--help`、`cli-schema get/list`、`agentHints.nextSteps` 为准**。

## 会话与预检

```bash
apifox --version
apifox --help
apifox project list
apifox project get <projectId>
apifox project settings get --project <projectId>
apifox branch list --project <projectId> --type all
apifox environment list --project <projectId>
apifox test-case category --project <projectId>
```

写入权限被拦：问用户「开外部 AI 编辑权限（直接编辑）」还是「用 AI 分支」。AI 分支命名规范：`ai/<年月日>-from-<来源分支>-<功能/模块>`；AI 分支选定后所有命令加 `--branch <name>`。

## 接口文档

```bash
apifox import --project <id> --format openapi --file spec/openapi.json --module-import-mode match-name --overwrite-mode overwrite [--branch <name>]
apifox endpoint list --project <id> [--branch <name>]      # 不传分页参数默认全量；分页需同时传 --page 与 --page-size
apifox endpoint list --project <id> --page 1 --page-size 500   # 分页写法（需自行翻页）
apifox endpoint get <endpointId> --project <id> [--branch <name>]
apifox endpoint delete <endpointId> --project <id> [--branch <name>]
```

增量：只导入 delta OpenAPI（包含被新增/修改的 operation）；删除接口单独 `endpoint delete`。不要用 `--delete-unmatched-resources`。

## 环境

```bash
apifox environment create "<name>" --project <id> --base-url <url>
apifox environment update <envId> --project <id> --file env-update.json [--branch <name>]
```

环境更新 payload 要先 `apifox cli-schema get environment-update` 并 validate。`baseUrls` 同时包含 `default` 与模块 server id（避免 `http:///`）。

## 测试用例

```bash
apifox cli-schema get test-case-create
apifox cli-schema validate test-case-create --file case.json
apifox test-case list --project <id> [--branch <name>]          # 默认全量；分页需同时传 --page 与 --page-size
apifox test-case create --project <id> --file case.json [--branch <name>]
apifox test-case update <caseId> --project <id> --file case.json [--branch <name>]
apifox test-case run <caseId> --project <id> -e <envId> -r "cli,html,json" --out-dir reports [--branch <name>]
apifox test-case run --endpoint <endpointId> --project <id> -e <envId>     # 某接口下全部用例
```

- `test-case-create` 关键：`apiDetailId`（Apifox endpoint id）、`categoryId`（来自 `test-case category`）、`parameters {path,query,header,cookie}`、`commonParameters {}`、`requestBody {type, data|parameters}`、`postProcessors [{type:"assertion", data:{...}}]`；详情看 schema 与 `apifox-test-case` skill。
- 同名用例：先 list 再 update，避免重复创建。
- 已知 CLI 2.2.11 现象：`test-suite run` 在分支/模块场景下 baseUrl 可能为空；用逐条 `test-case run -e <envId>` 更稳。

## 多步场景

```bash
apifox test-scenario list --project <id> [--branch <name>]
apifox test-scenario get <scenarioId> --project <id> --with-case-detail [--branch <name>]
apifox test-scenario create --project <id> --name "<name>" --folder-id 0 --priority 1 --description "..." [--branch <name>]
apifox test-scenario update <scenarioId> --project <id> --file scenario-update.json [--branch <name>]
apifox test-scenario run <scenarioId> --project <id> -e <envId> -r "cli,html,json" --out-dir reports [--branch <name>]
apifox cli-schema get test-scenario-update
apifox cli-schema validate test-scenario-update --file scenario-update.json
```

- `create` 只建元数据，不保存 `steps`；随后 `update --file` 写完整步骤。
- 绑定接口的步骤推荐：`{id, number, name, type:"http", bindType:"API", syncMode:"MANUAL", httpApiCase:{apiDetailId, projectId, name, parameters:{path,query,header,cookie}, requestBody:{type:"application/json", data:"..."}|{type:"none"}, postProcessors:[...]}}`。CLI 会按接口定义展开/补齐结构；接口定义里没有的 Header 会被丢掉。
- 后置处理器：`assertion`（`subject: httpCode|responseJson|responseText|responseHeader|responseCookie|duration|globals|local...`、`comparison`、`path`、`value`）与 `extractor`（`variableName`、`variableType: globals|local|environment|moduleVariables`、`subject: responseJson|responseHeader|responseCookie|responseText|...`、`expression`）。

## 报告与排障

- `apifox run` / `test-case run` / `test-scenario run` 支持 `-r "cli,html,json"`、`--out-dir`、`--out-file`；失败详情看 JSON 报告 `result.failures`。
- 问题排查顺序（`apifox-cli-checkup` skill 有更完整版）：登录是否有效 → 分支/环境是否传对 → 资源是否真的写到当前分支 → 页面看不到是否是 `categoryId`/分支问题 → CLI 版本（`apifox --version`）是否过旧。
- 不要凭记忆拼 JSON payload：先 `cli-schema get <key>`，生成后 `cli-schema validate`，再执行写命令。
