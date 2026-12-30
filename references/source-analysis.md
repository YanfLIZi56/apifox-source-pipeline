# Source Analysis · 从源码提取接口清单（Phase 1）

目标：Agent 直接读代码，产出 `analysis/inventory.json`。只记事实（路径、方法、参数位置、模型字段、来源），语义裁剪留给 Phase 2（请求体字段裁决）与鉴权发现（`auth-analysis.md`）。

## 方法

1. **定位入口**：用 glob/rg 找路由与控制器；读 1–2 个代表性 Controller/DTO 了解项目风格，再按模块展开。
2. **同构模块差分阅读（省 token 的关键）**：生成式代码（RuoYi/Nest CRUD scaffold 等）常有一批结构 95% 相同的模块，逐个全读等于把同一个控制器读 N 遍。正确做法是**便宜地验证相似，而不是假设相似**：
   1. **代表模块深读**：第一个模块全量深读（Controller+domain+Service+Mapper），建立模式模板；
   2. **相似性闸门**：其余模块先做一次 grep 级结构比对（方法数、注解模式、行数量级）；符合模板 → 定向扫描；不符合（手写逻辑、不同框架用法）→ 老老实实全读，正确性优先；
   3. **定向扫描**（模板相似时只把这些载入上下文）：
      - domain 的**字段声明区**（前 40-60 行：字段+注释+校验/序列化注解）——每个模块必读，它便宜且是字段裁决的直接证据；
      - Service 的**业务规则信号**：grep `ServiceException|SecurityUtils|@Transactional|hasRole` 等，只读命中处上下文；
      - Mapper XML 的 `<if test>` 条件与 insert 列清单（筛选参数与必填列所在）；
      - Controller 的注解与方法签名（权限串、路径），方法体与模板一致就不读。
   4. **样板验证防漏**：getter/setter 样板跳过前先验证——数 getter 总数 vs `return this.` 数，相等则样板确认；不等则定位非平凡 getter 读掉（防计算属性、getter 上挂 `@JsonIgnore`）。
   5. 工作区记 `same-as: <代表模块>, deltas: {...}`（notes 或模型 notes 里），复用裁剪结论。
3. **按用户范围过滤**：`config.scope` 的 include/exclude；框架自带接口（health、swagger、actuator、内部管理）默认不纳入文档，除非用户要求。登录/注册/验证码/刷新 Token 等鉴权入口始终纳入文档。
4. **记录 `operationKey`**：固定 `"METHOD /full/path/{param}"`，与 `method`、`path` 完全一致；参数用 `{name}` 占位。`operationId` 可给稳定值。
5. **参数**：`in` 只能是 `path|query|header|cookie`。记录 `name`、`type`（JSON Schema 风格：string/integer/number/boolean/array/object/file）、`required`、`nullable`、`description`、`example`、`constraints`、`sourceRef`。Spring 未加注解的复杂对象按 query 对象展开；`HttpServletRequest/Response` 等忽略；`@CurrentUser` 之类的注入参数不算客户端入参。
6. **请求体**：`requestBody: { required, contentType, model }`，`model` 指向 `models` 里的类名；`multipart/form-data`、`application/x-www-form-urlencoded` 也写真实 contentType。字段细目放 `models`，Phase 2 再用 `field-analysis.json` 按接口裁决。
7. **模型**：把请求体/查询对象引用到的类都列进 `models`。**模型字段是全流程唯一的字段定义源**（差分式 field-analysis 从这里继承 type/nullable/证据），所以每列尽量带 `sourceRef`；父类继承字段也要列出；泛型 `List<T>`/`T[]` 用 `type: array` + `items: {type, format?, model?}`；嵌套对象用 `type: object` + `model`；枚举标 `type: string` + `enum`（如果知道取值）；日期/时间用 `string` + `format: date|date-time`；文件用 `file`。类型拿不准可标 `unknown` 并在 `notes` 说明。
8. **响应**：有把握就写 `responses`（status/description/contentType/schema/example），尤其是登录返回 token、统一包装、列表结构、错误信息；不确定可留空，由 `config.openapi.responseEnvelope` 兜底。读统一返回类和全局异常处理器，确定业务码/HTTP 状态码含义（写入 `config.openapi.responseEnvelope` 或 `responses`）。响应描述遵循 `description-style.md`：项目级约定写一次。
9. **特殊接口**：SSE/WebSocket/流式接口 `streaming: true`、`produces` 类型写入 `responses`（如 `text/event-stream`）；文件上传标记 content type 与字段类型；被注释掉/已废弃的路由写 `deprecated` 或跳过并在 `notes` 说明。
10. **来源证据**：每个 endpoint 带 `sourceRefs`（`相对路径:行号` 或方法名）；模型字段尽量带 `sourceRef`。**证据只留工作区，不写进接口/字段描述**（见 `description-style.md`）。
11. **描述风格**：接口 description 只写权限串 + 特有业务行为，遵循 `references/description-style.md` 的两条判据。

## 各框架速查（按实际代码验证）

| 框架 | 路由在哪 | 参数绑定 | DTO/校验 |
|---|---|---|---|
| Spring Boot MVC | `@RestController` + `@RequestMapping` + `@Get/Post/Put/Delete/PatchMapping` | `@PathVariable`、`@RequestParam`、`@RequestHeader`、`@CookieValue`、`@RequestBody`、未注解复杂对象按 query 绑定 | Lombok `@Data` 类、`@Valid` + Jakarta/`javax.validation`、`@JsonIgnore`/`@JsonProperty`/`@JsonFormat` |
| Spring WebFlux | 注解同上或 RouterFunction | `@RequestBody`（Mono/Flux）、`ServerRequest` | 同上；SSE 返回 `Flux<ServerSentEvent<T>>` |
| FastAPI | `APIRouter` / `@app.get/post/...` | 路径参数、`Query`、`Header`、`Cookie`、`Body`、Pydantic 模型、`Depends` | Pydantic `BaseModel` / `Field(alias, default, ...)`；`Annotated` |
| NestJS | `@Controller` + `@Get/@Post/...` | `@Param`、`@Query`、`@Headers`、`@Body`、自定义 param decorator | DTO class + `class-validator`（`@IsNotEmpty`、`@IsOptional`…）、`ValidationPipe` |
| Express | `router.get/post/...` | `req.params/query/body/headers/cookies`，中间件校验 | Joi/Zod/celebrate/class-transformer |
| Go Gin/Echo | `router.Group` + `GET/POST/...` | `c.Param/Query/ShouldBind`；`Context` | struct tag `json:"x" binding:"required"` / `validate:"required"` |

## 范围与完成判据

- 范围内每个 Controller/路由都有 endpoint 条目；未纳入的写进 `notes` 或 `analysis/questions.md`。
- 每个 `operationKey` 唯一且与 `method/path` 一致；每个 `requestBody.model` 都存在于 `models`。
- 所有 endpoint 带 `sourceRefs`；读完登录/注册/鉴权入口（Phase 1 的鉴权发现紧接着按 `auth-analysis.md` 完成 `auth-analysis.json`）。
- 不把猜测写进事实字段；未确定的标 `unknown` 或写入 `questions.md`。
