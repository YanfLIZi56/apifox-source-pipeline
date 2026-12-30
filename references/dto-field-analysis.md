# DTO Field Analysis · 按接口裁决请求体字段（Phase 2）

目标：产出 `analysis/field-analysis.json`。解决 Apifox IDEA 插件等静态工具的两个问题：识别不到复杂对象，或把整个 DTO 所有字段都铺进请求体（`createTime/delAt/updateBy/tenantId` 等）。**按 operation 裁剪，而不是按类共享。**

## 输入

- `analysis/inventory.json` 中的 `requestBody`（每个 operation 对应的模型名与原始字段）
- 源码：Controller → Service/ServiceImpl → Mapper/Mapper.xml/SQL → Entity/数据库 DDL → DTO 字段注释/校验注解/序列化注解
- `analysis/auth-analysis.json`（判断某字段是否其实来自 token 而不是 body）

## 先扫 DDL，再标必填（MyBatis/生成式代码必做）

源码层没有 `@Valid` 不代表字段随便缺：**DDL 的 NOT NULL 无默认值列是硬约束**，缺失时服务端直接 500 SQL 错误（且错误信息暴露表结构）。Phase 2 开始时先扫一遍建表 SQL（`sql/*.sql`、flyway/liquibase 脚本、或问用户要 DDL）：

- `NOT NULL` 且无 `DEFAULT` 的列 → 该字段在写入接口标 `required: true`，description 注明「DDL 必填，缺失时服务端报错」；
- DDL `COMMENT` 里的枚举说明（如 `level int NOT NULL COMMENT '1=国家级, 2=省部级'`）→ 直接写进 `constraints.ddlEnum` 与 description，不要自己编枚举；
- 这一步能避免"到 Phase 5 跑测试才发现必填、多走两轮返工循环"。

真实教训：RuoYi 项目的 `papers.level`、`projects.status` 等字段源码无任何校验，靠 DB 兜底——测试期才发现，多走了 排查→改分析→重编译→增量同步→改用例→重跑 两轮。

## 差分写法（省 token 的正确姿势）

同构 CRUD 的字段分析高度重复（12 个操作 × 相同的样板排除）。field-analysis 支持差分表示，`validate.mjs` 校验解析后的视图、`build-openapi.mjs` 按解析视图渲染，与绝对式产物逐字节等价：

- **字段继承**：操作 `fields` 里只写 `name` + 业务差异（`required/description/example/constraints/enum`）；`type/format/nullable/evidence` 省略时从 `inventory.models` 同名字段继承（`description ← notes`、`evidence ← sourceRef`；**required ⇒ nullable false**，可选字段才继承模型可空性）。无模型可继承的操作（如 multipart 上传）仍需显式全属性。
- **默认排除 `exclusionDefaults`**：BaseEntity 样板（`createTime/updateTime/params/ids`）声明一次全局生效；模型特有的样板排除按模型名声明；操作级 `excluded` 只写差异条目。
- **逃生舱**：默认排除的字段若某操作确实要用（如 PUT 的 `id`），写进该操作 `fields` 即可——include 优先于默认排除。

```jsonc
// 差分示例：POST /achieve/papers 的 fields 只剩业务判断
{
  "exclusionDefaults": {
    "_global": [
      { "name": "createTime", "reason": "服务端统一填充", "category": "server-managed", "evidence": ["各 ServiceImpl setCreateTime"] },
      { "name": "params", "reason": "BaseEntity 查询容器", "category": "internal", "evidence": ["BaseEntity.java:46-48"] }
    ],
    "Papers": [
      { "name": "userName", "reason": "联表展示字段，SQL 不读取", "category": "not-used-in-operation", "evidence": ["PapersMapper.xml:46-92"] }
    ]
  },
  "operations": [
    {
      "operation": "POST /achieve/papers", "model": "Papers",
      "fields": [
        { "name": "title", "required": true, "description": "论文题目（业务必填：服务端无校验）" },
        { "name": "userId", "required": true, "description": "第一作者用户 id（列表按其隔离）" },
        { "name": "level", "required": true, "constraints": { "ddlEnum": "1=国家级, 2=省级" }, "description": "DDL 必填" },
        { "name": "publishDate", "example": "2026-05-01" }
      ],
      "excluded": []
    }
  ]
}
```

每条仍然必须有证据（继承的 `sourceRef` 或显式 `evidence`），零"无证据结论"的红线不变。

## 每个带请求体的接口都要做

1. 从 `inventory.endpoints` 列出所有 `requestBody != null` 的 operation（含不同接口复用同一 DTO 的情况，每个都要单独裁决）。
2. 对每个 operation 读实现代码，回答每个模型字段的去留：
   - **include**：该接口真的会读/校验/写库的字段 → 写入 `fields`。
   - **exclude**：写入 `excluded` 并选类别与理由：
     - `not-used-in-operation`：同一 DTO 用于多接口，此接口不读该字段（如 `LoginUserDto` 在账号登录不用 phone/captcha，在手机号登录不用 account/password）
     - `server-managed`：主键、`createTime/updateTime/createBy/updateBy`、`deleted/delAt`、版本号等由服务端/Mapper/数据库自动填充
     - `internal`：内部编码、租户、审计、密钥引用等不对外暴露
     - `computed`：计算得出或只读回显
     - `ignored`：`@JsonIgnore`、`transient`、`static`、序列化忽略
     - `deprecated`：已废弃但仍留在类里
     - `other`
3. **类型**：JSON Schema 风格 `string|integer|number|boolean|array|object|file`；补充 `format`（`date`、`date-time`、`uuid`、`email`、`uri`…）、`enum`、`constraints`（`minLength/maxLength/pattern/minimum/maximum/minItems/uniqueItems/default` 等）。Java 日期：`LocalDate` → string/date，`LocalDateTime`/`Date` → string/date-time（看 `@JsonFormat` 实际格式）；`BigDecimal`/`Double` → number；文件上传 → `file` 或 `array items.file`。
4. **必填 `required`**（针对该 operation，不是按类）：综合以下证据判断——
   - 校验注解：`@NotNull`、`@NotBlank`、`@NotEmpty`、`@Valid`、`@Size(min=…)`、`@Pattern`、自定义校验注解；
   - Controller/Service 显式判空并抛异常；`Objects.requireNonNull`；`Assert.hasText`；Pydantic `Field(...)` / `Annotated[..., ...]`；Nest `class-validator`；Gin `binding:"required"`；
   - 基本类型（`int/long/boolean` 等）不能为 null；包装类型（`Integer/Long/Boolean`）默认可空，除非有校验/业务判空；
   - 缺省值：DTO/Service 给默认值且业务允许不传 → 不一定必填；
   - 唯一约束/数据库非空只在确实由该接口写入且缺失会失败时才标必填（先扫 DDL，见上方「先扫 DDL，再标必填」一节）；
   - 更新接口（PATCH/PUT）可能"传了才改"，字段通常非必填。
5. **可空 `nullable`**：字段值是否允许显式 `null`（注意与"必填"区分：必填字段通常不可空；可选字段可能不可为 null 只是可省略）。依据：包装类型、`@Nullable`、`required=false`、业务判空分支、Pydantic `Optional[...]`、TS `?`、Go 指针类型；不确定写 `nullable: true` 并在 `notes` 说明或提问。
6. **嵌套对象 / 数组对象**：递归给出 `fields` 与 `excluded`；例如 `OrderCreateDto.address: AddressDto` 需要把 `AddressDto` 也按 Interface 裁剪（去掉 `internalCode`、`createTime`）。数组 `items: { type: "object", model: "X", fields: [...], excluded: [...] }`。父类/继承字段也要出现在模型或子字段分析中。
7. **描述与示例**：`description` 用中文写清楚字段含义、单位、枚举值、格式；`example` 用安全占位数据（不要用真实手机号、密钥、token）。来自字段注释、注解 message、校验规则、Service 用法。
8. **证据 `evidence`**：每个 include/exclude 字段至少一条 `file:line` 或 `方法名 + 行为`。结论是 Agent 判断的，不是脚本猜的。

## 不确定时

- 不要猜成事实：在 `fields` 里按最保守方式标注，并写进 `analysis/questions.md`（最多 5 条，带默认建议）让用户确认；或标 `notes`。
- 同一 DTO 被多个接口复用、裁剪结果不同，属正常；按 operation 各写一条。
- 模型字段完全没有被 include/exclude 会被 `validate.mjs` 判错；确实想保留但不确定就标 `excluded` + `category: other` + 理由"待确认"并提问。

## 完成后校验

```bash
node <skill>/scripts/validate.mjs .apifox-agent
```

校验内容：每个 DTO 字段有裁决、无编造字段、类型与 inventory 原模型兼容、嵌套对象递归一致、每条结论有 evidence；失败按报错修正，不要绕过校验器。

完成判据：校验退出码 0；每个带请求体接口都有分析；零个字段漏裁决；不确定项都进了 `questions.md`。
