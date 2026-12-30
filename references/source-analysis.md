# Source Analysis · 从源码提取接口清单（Phase 1）

目标：Agent 直接读代码，产出 `analysis/inventory.json`。只记事实（路径、方法、参数位置、模型字段、来源），语义裁剪留给 Phase 2（请求体字段裁决）与鉴权发现（`auth-analysis.md`）。

## 方法

1. **定位入口**：用 glob/rg 找路由与控制器；读 1–2 个代表性 Controller/DTO 了解项目风格，再按模块展开。大仓库可按模块分组阅读，合并时再校验一致性。
2. **按用户范围过滤**：`config.scope` 的 include/exclude；框架自带接口（health、swagger、actuator、内部管理）默认不纳入文档，除非用户要求。登录/注册/验证码/刷新 Token 等鉴权入口始终纳入文档。
3. **记录 `operationKey`**：固定 `"METHOD /full/path/{param}"`，与 `method`、`path` 完全一致；参数用 `{name}` 占位。`operationId` 可给稳定值。
4. **参数**：`in` 只能是 `path|query|header|cookie`。记录 `name`、`type`（JSON Schema 风格：string/integer/number/boolean/array/object/file）、`required`、`nullable`、`description`、`example`、`constraints`、`sourceRef`。Spring 未加注解的复杂对象按 query 对象展开；`HttpServletRequest/Response` 等忽略；`@CurrentUser` 之类的注入参数不算客户端入参。
5. **请求体**：`requestBody: { required, contentType, model }`，`model` 指向 `models` 里的类名；`multipart/form-data`、`application/x-www-form-urlencoded` 也写真实 contentType。字段细目放 `models`，Phase 2 再用 `field-analysis.json` 按接口裁决。
6. **模型**：把请求体/查询对象引用到的类都列进 `models`。字段含父类继承来的字段；泛型 `List<T>`/`T[]` 用 `type: array` + `items: {type, format?, model?}`；嵌套对象用 `type: object` + `model`；枚举标 `type: string` + `enum`（如果知道取值）；日期/时间用 `string` + `format: date|date-time`；文件用 `file`。类型拿不准可标 `unknown` 并在 `notes` 说明。
7. **响应**：有把握就写 `responses`（status/description/contentType/schema/example），尤其是登录返回 token、统一包装、列表结构、错误信息；不确定可留空，由 `config.openapi.responseEnvelope` 兜底。读统一返回类和全局异常处理器，确定业务码/HTTP 状态码含义（写入 `config.openapi.responseEnvelope` 或 `responses`）。
8. **特殊接口**：SSE/WebSocket/流式接口 `streaming: true`、`produces` 类型写入 `responses`（如 `text/event-stream`）；文件上传标记 content type 与字段类型；被注释掉/已废弃的路由写 `deprecated` 或跳过并在 `notes` 说明。
9. **来源证据**：每个 endpoint 带 `sourceRefs`（`相对路径:行号` 或方法名）；模型字段尽量带 `sourceRef`。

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
