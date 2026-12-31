# CLI 速查 · 按问题查阅

先看本机 `apifox <命令> --help`。项目命令传 `--project <id>`，支持分支的命令指定 `--branch <name>`，省略通常指向主分支。不要打印凭证或未经脱敏的响应。

| 目的 | `apifox` 子命令 |
|---|---|
| 预检 | `--version`、`project get <id>`、`project settings get`、`branch list --type all`、`environment list` |
| 查真实 ID | `endpoint list`、`endpoint get <id>`、`test-case category`；若分页必须查完 |
| 核对已有内容 | `test-case get <id>`、`test-scenario get <id> --with-case-detail` |
| 执行 | `test-case run <id> -e <envId>` 或 `test-scenario run <id> -e <envId>`；必要时加 `-r "cli,html,json" --out-dir <安全目录>`，只提取脱敏 `result.failures` |

文档走 `sync-apifox.mjs`。环境 `baseUrls` 需覆盖 default 和目标服务，检查 `serverId` 与环境 ID，防止请求落到错误环境或 `http:///`。

## 用例和场景

1. 先在 `config.apifox.categories` 配置真实分类 ID，核实 `spec/endpoint-map.json`。改 design 后重新渲染。`--out` 自定义路径建议用绝对路径。
2. `node <skill>/scripts/apply-payloads.mjs .apifox-agent --cases` 或 `--scenarios`，可同时指定；选项后可跟一个目录或该目录内单个文件（相对工作区）。只读本轮 `.render-batch`。预检核对目标、登记 ID 和实际写入结构；确认后加 `--yes`。同一工作区不要并发执行。
3. `tests/applied.json`、`scenarios/applied.json` 按稳定 designId 登记。明确 `NOT_FOUND` 才重建。场景先登记元数据再写步骤，中断直接重跑。创建结果不明或登记丢失时先核对远端，**不要直接重跑创建**。对单个文件加 `--adopt`，确认同项目分支、同接口、唯一同名对象及覆盖内容后加 `--confirm-adopt=<id> --yes`。歧义或旧表无目标信息时停下核对。

## 结构排错

本地 `cli-schema get <key>`、`cli-schema validate <key> --file <path>` 不传项目参数；执行器按动作自动检查。JSON 用 UTF-8 无 BOM。更新嵌套对象和数组会整组替换，先查完整资源，再把要保留的内容补进 design。

- 用例：`apiDetailId`、`categoryId`、`parameters` 四数组、`commonParameters`、`requestBody.data`（JSON 字符串）。处理器用 `{type,data,enable,defaultEnable}`；断言用 `httpCode`、`responseJson`、`equal`，提取器用 `expression`、`variableName`、`variableType`。
- 场景：`http` 步骤默认 `bindType: API`、`syncMode: MANUAL`，在 `httpApiCase` 指定接口和参数。绑定会重建请求，接口没声明的 Header 可能丢失。`customHttpRequest.path` 必须为完整 URL。
