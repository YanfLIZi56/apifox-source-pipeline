# Phase 2 · 按接口裁剪 DTO

从 `inventory.endpoints` 枚举所有有 `requestBody` 的 operation，各写一条 `analysis/field-analysis.json` 的 `operations[]`。同一类的创建、更新或不同登录方式分开判断，不复制整类字段。

## 每个字段问四个问题

1. **能传吗？** 看实际绑定方式、序列化别名、读写方向、忽略项、父类、校验分组和转换器。服务端从上下文注入的身份、租户及审计信息不因此成为客户端参数。
2. **传了有用吗？** 跟踪 Controller → Service → Mapper/SQL，核实读取、校验、分支、覆盖与落库。只在有业务作用或影响请求是否合法时包含；无用字段写排除理由。主键和版本号可能创建时自动生成、更新时必须提交。
3. **能省略吗？** `required` 取决于本操作省略是否失败。查校验入口是否启用、分组和嵌套级联，再看 `@NotNull/@NotBlank/@NotEmpty`、显式判空、Pydantic 默认值、ValidationPipe 或 Go 绑定规则。`@Valid`、`@Size`、`@Pattern` 本身不证明非空；基本类型也可能自动获得零值。区分整个请求体必填与字段必填。
4. **能传 null 吗？** `nullable` 看显式 null 的反序列化、校验和业务分支。可省略不代表能传 null，必传也可能允许 null。包装类型、指针、`Optional` 或 TS `?` 不足以单独下结论。不确定时列入 `analysis/questions.md`，不猜测为 true 或伪装成已确认的排除。

生成式项目先扫建表和迁移脚本，再查实际 insert/update 列、动态 SQL、触发器和服务端填充。只有该操作确实写入、缺值无补偿且会失败，才能用 `NOT NULL` 无默认值支持必填结论。更新要区分“未传不改”和“全量替换”。唯一约束本身不代表必填。DDL 注释中的枚举与代码核对后再写，标明数据库兜底和业务校验的区别。

## 差分写法

- `fields` 写 `name` 和差异。`type/format/model/items` 等从同名原模型继承，`description` 可取 `notes`，`evidence` 可取 `sourceRef`。`required` 默认 false；未写 `nullable` 时必填字段取 false，否则继承模型。例外显式覆盖，无模型时写全。结构声明不能证明业务判断，附上相关实现证据。
- `excluded` 逐项给 `name/reason/category/evidence`。分类：本操作不用 `not-used-in-operation`、服务端维护 `server-managed`、内部 `internal`、计算 `computed`、忽略 `ignored`、废弃 `deprecated`、其他 `other`。
- 模型共性排除写 `exclusionDefaults.<模型名>`，只有跨模型同义才用 `_global`。操作的显式 `fields` 优先于默认排除，不得同时显式包含和排除。对象下写 `fields/excluded`，数组对象写 `items: {type: "object", model, fields, excluded}`；逐层检查遗漏、冲突、继承字段。

示例片段：假定 `Order` 仅有以下三列，创建时不收 `id`，更新时可显式包含它。

```json
{
  "exclusionDefaults": {
    "Order": [
      {"name":"id","reason":"创建时生成","category":"server-managed","evidence":["db/order.sql:3"]}
    ]
  },
  "operations": [{
    "operation":"POST /orders","model":"Order",
    "fields":[
      {"name":"amount","required":true,"description":"金额（分）","constraints":{"minimum":1},"evidence":["src/OrderService.java:28"]},
      {"name":"memo","example":"测试订单"}
    ],
    "excluded":[]
  }]
}
```

核对实际传输类型 `string/integer/number/boolean/array/object/file`。日期按序列化格式判断 `date/date-time`，金额注意字符串和数值区别。枚举写 `enum` 并保持值类型；长度、范围、正则、数组限制、默认值写 `constraints`。描述按入口两判据，示例使用满足约束的脱敏数据。校验报错修正证据或分析，不为通过校验编造裁决。
