# Phase 1 · 路由与原始模型

`analysis/inventory.json` 只记录可核实的事实。按 `config.scope` 列出路由注册点，核实启用的配置、模块挂载、全局前缀、版本和网关改写。保留业务所需的登录、刷新等入口；框架自带的健康检查、文档、管理接口默认排除。已注释的路由不算部署，仍生效的旧接口标 `deprecated`。

## 同构模块怎么少读

1. 代表模块完整追踪 Controller → DTO/父类 → Service → Mapper/SQL。记录结构、业务规则和证据路径。
2. 逐模块对比路由、方法签名、注解、分支和调用。数量或行数相近不证明逻辑相同。核实模板部分后跳过相同的样板；手写逻辑、权限差异、异常分支、动态注册或比对不清时读全。
3. 每个模块仍查字段声明、序列化注解、非平凡 getter/setter、Service 判空/身份/事务、Mapper 条件和写入列。`notes` 可记 `same-as` 与差异；不得复用别处的证据行号。

## 定位绑定，只看当前框架

| 框架 | 入口和参数证据 |
|---|---|
| Spring MVC | 合并类和方法的 `RequestMapping` 及派生注解。核对 `PathVariable`、`RequestParam`、`RequestHeader`、`CookieValue`、`RequestBody`、`RequestPart`；复杂对象按实际 query/表单绑定展开。排除 Servlet 对象、`CurrentUser` 等注入项 |
| WebFlux | 同上，另查 RouterFunction、ServerRequest、Mono/Flux 元素类型与 `produces` |
| FastAPI | `include_router`、路径变量、Query/Header/Cookie/Body、Depends 链、Pydantic 别名和默认值 |
| NestJS | 全局前缀、Controller、Param/Query/Headers/Body、自定义装饰器与 ValidationPipe |
| Express | 按挂载顺序读 router、中间件、`req.params/query/body/headers/cookies` 及 Joi/Zod |
| Gin/Echo | 路由组、Param/Query、Bind 的来源与顺序、struct 的 json/form/binding/validate 标签 |

## 落盘与覆盖

- 每个方法和实际路径组合一条 `endpoints[]`。唯一 `operationKey` 如 `GET /orders/{id}`，与大写 `method`、`path` 精确一致。填 `tag`、`summary`、稳定 `operationId`（可选）和 `sourceRefs`。同方法同路径按不同条件分派不能静默覆盖，先确认表达方式。
- `params[]` 记录 `in`（path/query/header/cookie）、外部 `name`、`type`、必填、可空、约束、示例及 `sourceRef`。路径占位符逐个对应且必填。按真实 Content-Type 填 `requestBody: {required, contentType, model}`，区分 JSON、表单和 multipart。
- `models` 包含引用的原始类、父类字段和嵌套类型。记录 `source`；各字段写 `name/type/nullable/sourceRef`。对象用 `model`，数组用 `items: {type, format?, model?}`，文件用 `file`。核对实际序列化名称。未知类型只作待查标记，不直接发布。
- 读统一包装、异常处理器与业务返回分支；核实 HTTP 状态、业务码、分页、错误、响应类型。公共值写 `config.openapi.responseEnvelope`，例外写 `responses[]`。SSE 标 `streaming: true`，其他协议不伪装成 SSE。
- 反查注册点与清单的差集，列出每个未纳入原因。核对模型引用、公开依据或 `authSchemeId`。`dependencies` 补齐未出现在证据里的依赖文件，包括公共路由、配置和查询实现；缓存不推断调用图。
