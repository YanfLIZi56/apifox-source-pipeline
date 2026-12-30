# Description Style · 描述分层规范（Phase 1/2/3 输出与 Apifox 文档通用）

> 一句话：**文档写给接口消费者，证据写给审计者；两者不能混。**
> 工作区产物（analysis/*.json 的 evidence/sourceRefs）是给"能回溯源码"的审计者看的；导出到 Apifox 的 description 是给"要用这个接口"的消费者看的。把校验实现、过滤器类名、Redis 会话机制写进接口描述，等于把审计材料塞给了消费者。

## 两条判据（写每条描述前过一遍）

1. **代码库主人测试**：项目的主人看到这句会意外吗？不意外就是废话，删。
2. **同框架迁移测试**：把这句话搬到另一个同框架项目还成立吗？成立就是框架噪音，删或上提到项目级。

反面示例（真实踩过）：

- ✗ `鉴权凭证（auth scheme: ruoyi-jwt；格式：Bearer {{ruoyi_token}}；校验实现：JwtAuthenticationTokenFilter（Spring Security 过滤器链）+ TokenService.getLoginUser 解析 JWT 并从 Redis 取 LoginUser）` → 实现细节属于 auth-analysis 的 evidence
- ✗ `业务状态码：200 成功；401 认证失败；403 无权限；400/500 业务错误` → 每个接口都写一遍，消费者看第二遍就烦
- ✓ `鉴权凭证，格式：Bearer {{ruoyi_token}}` → 消费者只需要知道怎么带

正面示例（保留的业务信息，一句不多）：

- ✓ `课题经费（万元），不传按 0 处处理`
- ✓ `课题成员全量列表：更新时先删除原成员再按此列表重建，须含至少一名 isHost=1`
- ✓ `论文题目（业务必填：服务端无校验，缺失时 DB 层报错）`

## 分层规则：约定写一次，行为写到位

| 层 | 写什么 | 写在哪 | 示例 |
|---|---|---|---|
| 项目级（一次） | 响应包装结构、业务码语义表、鉴权携带方式、通用分页参数 | `config.openapi.description` 或项目描述；凭证格式由 `authParamFor` 自动生成一句 | 「统一响应 {code,msg,data?}，HTTP 恒 200，业务码见项目说明」「pageNum/pageSize 分页」 |
| 接口级 | `@PreAuthorize`/权限字符串 + **本接口特有的业务行为**：数据隔离、级联、副作用、校验规则、状态流转 | `inventory.endpoints[].description` | 「数据隔离：非 manager 角色仅可见本人」「删除时级联删除 project_members」「缺少主持人返回 400」 |
| 字段级 | 业务语义 + **非显然**的默认值/约束/枚举；单位 | `field-analysis` 的 `description` | 「不传按 0 处理」「DDL 必填，缺失时 500」「1=独著, 2=合著, 3=主编」 |

**禁止进接口/字段描述的内容**（属于工作区证据层）：

- 框架实现细节：过滤器/拦截器类名、Redis/JWT 内部机制、`useGeneratedKeys` 等 Mapper 细节
- 通用框架常识：Bearer 前缀含义、`{code,msg,data}` 包装解释、REST 语义
- `file:line` 源码引用（`build-openapi.mjs` 已不再把 sourceRefs 写入接口描述）
- 跨接口重复的项目级约定（写一次，别复制 N 遍）

## 与各阶段的接口

- **Phase 1（inventory）**：endpoint.description 按上表「接口级」写；模型字段证据只进 `sourceRef`，不写成长描述。
- **Phase 2（field-analysis）**：字段 description 按上表「字段级」写；排除理由/evidence 留在工作区，不导出（excluded 本来就不渲染）。
- **Phase 3（build-openapi）**：`authParamFor` 生成的凭证参数描述只含使用格式；securityScheme 描述只含方案名；无 description 的接口不再回退填充源码位置。
- **Phase 5/6（测试）**：断言 `rationale` 是给用户看的设计依据，可以含源码证据——但它只留在 design.json/报告里，不进 Apifox 文档。

## 自查

编译后抽查 `spec/openapi.json`：随机挑 5 个接口的 description 与 5 个字段 description，逐条跑两条判据；发现框架噪音就回到对应产物修描述，再重新 build。
