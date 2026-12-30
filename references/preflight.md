# Preflight · 开局预检与用户确认

目标：在动手前确认环境、范围、权限与测试数据，把选择写进 `.apifox-agent/config.json`，避免后面返工或误写云端。

## 1. 先看现场（只读）

- 当前目录 / 用户指定的项目目录：有没有 `.apifox-agent/`？有就先读 `config.json`、`sync/sync-state.json`、`analysis/questions.md`，恢复已选范围、项目与同步状态，不要重新问已经回答过的问题。
- 语言与框架线索：`pom.xml` / `build.gradle`（Spring）、`pyproject.toml` / `requirements.txt` + `main.py`（FastAPI/Flask/Django）、`package.json`（NestJS/Express）、`go.mod`（Gin/Echo）等。
- Git：`git rev-parse --is-inside-work-tree`、`git log -1`、`git status --short`；不是 Git 仓库也照跑，但后面同步会靠询问用户确认变更。
- Apifox CLI：`apifox --version`、`apifox --help`。没装时按 `apifox-cli` skill 安装并让用户登录；**不要打印 token**。检查登录：`apifox project list`（失败说明需要 `apifox login` / 用户提供令牌）。
- 如果用户已指定项目：`apifox project get <id>`、`branch list --type all`、`environment list --project <id>`、`test-case category --project <id>`，记录 main 分支与各环境 baseUrl。不要自动新建项目或分支。

## 2. 需要用户确认的事（一次问完，最多 5 条，每条给默认建议）

1. **目标项目与写入方式**：哪个 Apifox 项目（给我 projectId，或确认新建）？写 main 还是先开 AI 分支？如果被 AI 写入权限拦截，是开启"外部 AI 编辑权限"还是用 AI 分支？把选择写进 `config.json` 的 `apifox.writeMode` / `apifox.branch`。
2. **接口范围**：项目里常有框架自带（健康检查、Swagger、Actuator、管理后台、内部工具）接口不需要写/不需要测。请用户圈定**业务模块或路径**（写入 `config.json.scope`）。登录/注册/验证码/刷新 Token 等鉴权接口始终保留在接口文档里（测试与场景需要），但测试是否覆盖可按用户意见。
3. **运行环境与探测**：有没有可用的测试环境 baseUrl / 本地能否启动服务？是否允许对测试环境做一次登录/注册正向探测（**绝不对生产探测**）？有没有测试账号，或者允许 Agent 自己注册测试账号？如果都没有，说明将改用本地契约桩，并征得用户同意（`config.json.runtime.allowLocalStub=true`）。
4. **验证码/短信/OTP 等验证**：有没有测试环境的万能验证码、验证码查询接口、邮件/短信测试箱、OCR/识别脚本？记录到 `config.json.runtime` 和 `analysis/questions.md`。
5. **数据上云确认**：接口文档会写入用户的 Apifox 项目（云端）。如果代码/字段名属于敏感项目，先确认允许；示例与报告里不写真实密钥、token、个人隐私数据。

用户没回复的项给默认假设并写入 `analysis/questions.md`，不要卡住；涉及云端写入的确认不能省略。

## 3. 初始化工作区

- 没有 `.apifox-agent/` 时：从 `<skill>/assets/config.template.json` 生成 `.apifox-agent/config.json`，并把 `<skill>/assets/workspace.gitignore` 复制为 `.apifox-agent/.gitignore`。
- `config.json` 里填：`project.name/sourceRoot/language/framework`、`apifox.projectId/environmentId/branch/baseUrl/writeMode`、`openapi.title/version/servers/responseEnvelope`、`scope`、`runtime`。环境变量名、账号密码等敏感值不要写入。
- `apifox.categories` 可写入 `apifox test-case category --project <id>` 返回的 正向/负向/边界值/安全性/其他 分类 ID，避免后续创建用例不可见。
- `sourceRoot` 相对 `.apifox-agent` 的上一级目录；如果源码在别处可用绝对路径；`repoRoot` 可选（源码目录的 Git 根）。

## 4. 完成判据

- `config.json` 存在并包含项目、源码、Apifox 项目与范围配置。
- 需要用户选择的权限/范围/环境/测试数据问题已提问并记录答案或默认假设。
- 没有未确认的云端写入；没有读取或打印任何密码、token、密钥。
