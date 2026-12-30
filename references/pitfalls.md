# Pitfalls · 踩坑手册（症状 → 原因 → 处理）

## Apifox CLI / 权限 / 分支

1. **写入报 `Automation caller branch required`**
   原因：Apifox 项目没开"外部 AI 编辑权限"，CLI 以自动化身份写主分支被拦。处理：让用户二选一——开启 项目设置 → 功能设置 → 外部 AI 编辑权限 → 直接编辑；或用 AI 分支（`apifox branch create --type ai --name ai/<年月日>-from-<来源分支>-<模块> --from main`，遵守命名规范），写入时所有命令带 `--branch <name>`。不自动创建/不自动合并 AI 分支。AI 分支 24 小时内与来源无差异会被自动归档。
2. **导入后请求地址变成 `http:///path`**
   两个根因，各有修法：
   - 环境级：模块 server（`id`/`moduleId` 是数字）与环境的 `baseUrls` 不匹配 → `sync-apifox.mjs` 首次导入后自动把环境 `baseUrls` 给 `default` 和所有模块 server id 配同一 baseUrl（`syncEnvironment`）。
   - **接口级（实测）**：OpenAPI 导入后 endpoint 的 `serverId` 为空串，运行器解析不到任何环境 baseUrl → `sync-apifox.mjs` 导入后会探测一个接口，发现 `serverId` 为空就批量绑定项目默认服务（`bindEndpointServers`，一次 get 探测零成本，已绑定则跳过）。手动修法：`apifox endpoint update <id> --file {"serverId":"default"}`。
3. **`apifox test-suite run` 在分支上 baseUrl 为空/异常**
   已知现象：套件运行取不到模块 baseUrl，单条 `test-case run -e <envId>` / `test-scenario run -e <envId>` 正常。处理：逐条/逐场景运行并汇总结果，别和套件运行器死磕。
4. **CLI 输出不是纯 JSON / 成功却报错**
   原因：stdout/stderr 混有 `ExperimentalWarning`、中文"创建后检查"提示；退出码不一定代表业务成功。处理：截取第一个 `{` 到最后一个 `}` 解析，判断 JSON 的 `success`；不要直接 `JSON.parse(stdout)`。需要 `--project` 的命令别把 `--project` 传给 `cli-schema validate`（它只做本地 schema 校验，不接受项目/分支参数）。
5. **创建测试用例后前端看不到**
   原因：`categoryId` 无效/不存在（必填用于前端显示）。处理：`apifox test-case category --project <id>` 获取真实 ID 并写入 `config.apifox.categories`；不要用 1/2 之类的猜测值。
6. **OpenAPI 导入把旧接口复制成新模块**
   原因：模块匹配用 OpenAPI `info.title`。改标题/拼错标题会新建模块。处理：保持 `config.openapi.title` 稳定；增量导入使用同一标题与 `--module-import-mode match-name`。不要用 `--delete-unmatched-resources` 做增量，会误删未包含在 delta 里的接口；删除接口用 `endpoint delete <id>`。
7. **`test-case-create` 的 `responseId` / `apiDetailId`**
   `apiDetailId` 必须用 Apifox 真实 endpoint id（`endpoint list`）；`responseId` 必须是该 endpoint `responses[]` 里的 id，不是响应组件 id。可省略 `responseId`。
8. **直接创建场景不保存 steps**
   `test-scenario create` 只建元数据；步骤要 `test-scenario update <id> --file`（或 import-steps）。先 `cli-schema get test-scenario-update`、生成并 `cli-schema validate` 再写。同名场景先 list 再 update，防止重复。
9. **场景绑定接口步骤里设置的 Header 不生效/被丢弃**
   原因：`bindType:"API"` 的步骤由 CLI 按接口定义重建参数，接口定义里没有的 Header 会被丢掉。处理：让 `build-openapi.mjs` 依据 `auth-analysis` 给受保护接口补上显式凭证参数（并重新导入文档），再写场景；不要在步骤里硬塞接口未定义的 Header。
10. **场景绑定步骤自动补了 DTO 空字段**
    CLI 展开时按接口 schema 补默认值（如 `phone:""`、`diaryDate:""`、`emotions:[""]`）。通常后端会忽略；若后端严格校验空字符串导致失败，改用 `customHttp` 步骤或调整请求体/接口文档，不要把失败当业务 bug。
11. **拼接 JSON body 里的变量**
    `"id": "{{diary_id}}"` 会把数字换成字符串；确认后端反序列化是否接受，必要时用前置脚本/自定义步骤。路径、Query、Header 的 `{{var}}` 是运行时替换，变量必须先提取（`globals`/`local` 作用域别混）。

## 源码 / 接口文档 / DTO

12. **复杂 DTO 被平铺成一堆 query/body 字段，或者全字段都进请求体**
    原因：Swagger/Apifox IDEA 插件按类机械展开。处理：按本 skill 的 `field-analysis.json` 按 operation 裁剪；不要依赖插件导入的请求体。
13. **`createTime/delAt/updateBy` 等内部字段出现在请求体里**
    在 `field-analysis.json` 标 `excluded` + `server-managed`/`internal`；别只靠字段名黑名单，读 Service/Mapper/Entity 确认。
14. **DTO 继承/父类字段、泛型、包装类型漏了**
    inventory 模型要列出父类字段；`List<T>`/`T[]` 用 `items`；`int` vs `Integer` 影响 nullable/required；`@JsonIgnore`、`@JsonProperty`、`@JsonFormat` 要读。
15. **Date/LocalDateTime/BigDecimal 文档类型不对**
    `LocalDate` → string/date；`LocalDateTime`/`Date` → string/date-time（按 `@JsonFormat`）；`BigDecimal/Double` → number；金额在文档里写清单位和精度。
16. **OpenAPI 3.0 的可空写法**
    用 `nullable: true`，不要用 JSON Schema 2020 的 `type: ["string","null"]`（Apifox 3.0 导入可能不认）。
17. **SSE / 文件上传 / 流式接口**
    SSE 响应是 `text/event-stream`，不是普通 JSON；不做普通 JSON 断言。文件上传请求体是 `multipart/form-data`，文件字段 `type:string, format:binary`。

## 鉴权 / 变量

18. **硬编码 `data.access_token` 或 `Authorization: Bearer`**
    token 可能在别的 body 字段、Set-Cookie 或响应头；业务接口可能读自定义 Header、Cookie 或 query。必须先读签发与 guard 代码（`auth-analysis.md`）并尽量做一次正向探测；以源码/探测为准。
19. **拦截器/守卫路径匹配误判**
    `addInterceptors` 只注册了某条路径、白名单 `excludePathPatterns`、FastAPI `Depends` 只在某些 router、Nest `@UseGuards` 只在某些 controller——要读注册处，不要凭"项目有 JWT 工具类"就认定所有接口需鉴权，也不要漏掉真正的保护。
20. **自定义 Header 名/前缀藏在配置里**
    如 `jwt.header`、`Authorization`、`X-Token`、`token-name`、Sa-Token 配置；前缀可能是 `Bearer `、`Token ` 或无。读配置 profile，不要假设。
21. **网关/代理改写鉴权头**
    Nginx/API Gateway 可能剥离 `Authorization` 或转成 `X-User-Id`；读网关/代理配置；探测时验证真实请求头。
22. **HttpOnly Cookie / Path / SameSite / Secure**
    JS 读不到 HttpOnly，但 Apifox 运行器/CLI 的 Cookie Jar 可以存；Cookie 的 Path 不匹配、Secure 在 http 下不发送、跨域不带 Cookie 是常见"登录成功但后续 401"的原因。必要时显式提取 Cookie 值并在后续 `Cookie` 头里带。
23. **短生命周期 Token / 一次性验证码**
    单接口用例里的固定 token 过期 → 用前置脚本/夹具刷新或把链路放进场景；短信/OTP 验证码有时效，优先测试环境万能码或查询接口，不要反复硬撞触发限流。
24. **多套鉴权并存**
    管理端/用户端、Web/App、API Key/JWT 混用：`auth-analysis.schemes[]` 分开记录；场景步骤绑定各自 scheme，变量名区分。
25. **测试/场景数据残留**
    没有删除接口的写入（如提交日记、注册）会在重复运行时冲突或污染列表断言；用唯一数据 + 清理步骤/测试库重置；场景最后一次运行后要说明残留。不要在真实共享环境用固定"脏数据"。
26. **把本地桩结果当成真实环境结果**
    本地桩（若有）只验证契约/用例/CLI 流程，不代表真实后端实现；报告中明确写"本地桩结果"，真实环境需要另跑一遍。
27. **切换项目/分支时同步状态串了**
    `sync/sync-state.json` 绑定 projectId/branch；脚本发现不一致会停止。换项目用新工作区或归档旧 `sync/` 再首次全量；不要硬改状态文件里的字段。
28. **敏感信息**
    不把真实 token、Cookie、密码、密钥、生产数据写进报告/示例/工作区；只记录字段名与来源。探测只对测试环境；不确定项目是否可以上 Apifox 云端时先问用户。
29. **绑定场景步骤把方括号参数原样发送被服务器 400（实测）**
    `bindType:"API"` 的步骤由 CLI 按接口定义补发全部 query 参数，`params[beginPublishDate]` 这类含 `[` `]` 的参数名**不做 URL 编码**，Tomcat 默认拒绝 → 400 + HTML 错误页（表现像"接口坏了"，其实是 CLI 编码缺陷）。`parameters.query` 里对该参数标 `enable:false` **不生效**。处理：该步骤在 design 里声明 `transport: "customHttp"`（`gen-scenario-payloads.mjs` 会把 query 直接并入 URL）；接口定义保留这些真实筛选参数，不要为迁就 CLI 删文档。
30. **customHttp 步骤的 `parameters.query` 结构不可靠（实测）**
    customHttp 的 header 参数生效、query 参数会被丢弃。处理：查询串写进 `path` URL（渲染器已如此处理），路径参数同样替换进 URL（`/orders/{id}` + `request.path.id` → `/orders/{{order_id}}`）。
31. **场景运行报「返回数据结构与接口定义不一致：data 应当是 null 类型」**
    响应 envelope 的 `data` 只写 `nullable: true` 没有 `type` 时，Apifox 会当作 null-only 校验，data 为对象即报不一致。处理：`config.openapi.responseEnvelope.schema.data` 写 `"type": ["object","array","string","null"]`（OpenAPI 3.0 的参数/响应 schema 里 Apifox 接受 type 数组；字段级可空仍用 `nullable: true`）。
32. **Windows 控制台编码连环坑（实测，一次列全）**
    - CLI 输出中文乱码：先 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8` 再执行；
    - **PS 5.1 把无 BOM 的 UTF-8 按 ANSI/GBK 读**：`Get-Content` → 回写会毁掉中文 JSON/MD（控制字符入文件）。凡是要改写 UTF-8 文件，用 node 脚本或 `[System.IO.File]::WriteAllText(path, text, [System.Text.UTF8Encoding]::new($false))`，不要 PS 管道往返；
    - `Out-File` 默认写 UTF-16/BOM：`apifox cli-schema validate --file` 会报「Unexpected token '﻿'」——用无 BOM 写入；
    - `node -e "内联脚本"` 的引号/转义会被 PS 破坏：一律写临时 `.cjs` 脚本文件执行；
    - CLI 大 JSON 输出落盘后用 node/grep 提取关键字段，不要整段读回上下文（省 token）。
