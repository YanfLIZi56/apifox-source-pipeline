# Phase 3 · 编译与评审

从项目根运行 `node <skill>/scripts/validate.mjs .apifox-agent`，处理错误和警告，再运行 `node <skill>/scripts/build-openapi.mjs .apifox-agent`。输出 `spec/openapi.json`，版本 3.0.3。编译通过只说明脚本接受这些输入，不证明契约反映真实实现。

## 按来源核对

| 输入 | 输出和重点 |
|---|---|
| `config.openapi` | `info`、`servers`、标签说明。核对环境、服务前缀和实际响应包装，别照搬模板 |
| `inventory.endpoints` | 按方法和路径逐项比对 operation 集合，路径数按去重路径算。查稳定 ID、参数位置和必填、描述、废弃标记。路径参数必须与占位符一一对应 |
| `field-analysis.operations` | 解析差分后生成各操作内联请求体。逐层对照 `properties`、`required`、可空、枚举、约束及示例，排除项不能出现在属性或示例中 |
| `auth-analysis.schemes` | `components.securitySchemes`、受保护操作的 `security` 和便于绑定步骤的显式凭证参数。查位置、名字、前缀、变量和公开接口，不能把真实凭证写进文档 |
| `endpoints[].responses` | 显式响应优先，否则回退 `config.openapi.responseEnvelope`。核对 HTTP 状态、业务码类型、分页与错误分支；有接口例外就显式填写 |

- 可空用 `nullable: true`，不用类型数组。`required` 是对象层的字段名数组，请求体自身的 `required` 另查。
- `multipart/form-data` 文件为 `string/binary`，多文件为数组、元素同型。表单不能按 JSON 解释。
- SSE 默认 `text/event-stream` 和 `string`，不做普通 JSON 断言。特殊响应不能靠统一包装猜测。
- 检查自动生成的示例是否符合范围、格式和嵌套裁剪。未知约束键不会自动进入 schema。描述不带内部证据或实现细节。

## 给用户的摘要

按模块报覆盖、遗漏及原因；列出有请求体的操作保留/排除数量与典型理由，同构结果合并、例外单列。说明鉴权来源、保护范围、是否实测、未决问题及破坏性变更。首次抽查代表接口和全部特例；增量复核所有变化项及其依赖。

先修上游再编译，不手改生成文件。遇到编译器无法表达的根数组、复杂联合类型、同状态多媒体响应或其他扩展时，明确差距并与用户确认扩展或单独维护方式。只要本地文件或评审时在此结束，未确认不写云端。
