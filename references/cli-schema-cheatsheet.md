# cli-schema 速查 · agent 常用 payload 结构（浓缩版）

> 1055+ 行的 `cli-schema get` 输出里 agent 真正用的只有这几块。**结构有疑义时以 `apifox cli-schema get <key>` 实时输出为准**；写入前照常 `apifox cli-schema validate <key> --file <path>`。payload 通常不用手写：`gen-case-payloads.mjs` / `gen-scenario-payloads.mjs` 已按本表渲染。

## test-case-create / test-case-update

```jsonc
{
  "name": "用例名",
  "categoryId": 123,              // 必填：apifox test-case category --project <id> 获取；无效会导致前端不显示
  "apiDetailId": 456,             // 必填：endpoint 真实 id（spec/endpoint-map.json）
  "method": "post",              // 小写，与接口一致
  "path": "/achieve/papers",      // 接口路径快照
  "parameters": { "path": [], "query": [PRM], "header": [PRM], "cookie": [] },  // 四个数组必填（可为空）
  "commonParameters": {},         // 必填，通常 {}
  "requestBody": { "type": "application/json", "data": "<JSON 字符串，不是对象>" },  // 无 body 用 { "type": "none", "data": "" }
  "preProcessors":  [PROC],       // customScript: data 是字符串
  "postProcessors": [PROC]        // assertion / extractor / customScript / delay
}
// PRM = { "id": "q1", "name": "pageNum", "value": "1", "type": "string", "enable": true }
//      文件字段 type:"file"，值用 "file://<路径>"（multipart）
// 断言 PROC = { "id": "post.0.assertion", "type": "assertion", "defaultEnable": true, "enable": true,
//   "data": { "name": "HTTP 状态码 200", "subject": "httpCode", "comparison": "equal", "value": "200", "path": "",
//             "extractSettings": { "expression": "", "continueExtractorSettings": { "isContinueExtractValue": false } } } }
//   subject 用 httpCode（不是 responseCode）/ responseJson（不是 responseBody）；comparison 用 equal（不是 equals）
// 提取 PROC = { "type": "extractor", "data": { "variableName": "x", "variableType": "local|globals", "subject": "responseJson",
//   "expression": "$.token", "extractSettings": { ...同上 } } }   // globals 时建议加 "shareScope": "PROJECT"
```

## test-scenario-create / test-scenario-update

```jsonc
// create 只建元数据（不保存 steps）；update 用 --file 写步骤
// create: apifox test-scenario create --project <id> --name <名> --folder-id 0 --priority <0-3>
// update:
{
  "name": "场景名", "description": "...", "priority": 1,
  "steps": [
    {
      "id": "step-1", "number": 1, "name": "步骤名", "type": "http",
      "bindType": "API", "syncMode": "MANUAL",
      "httpApiCase": { "type": "DEBUG_CASE", "name": "步骤名", "apiDetailId": 456, "projectId": 789,
        "parameters": { "path": [PRM], "query": [PRM], "header": [PRM], "cookie": [] },
        "requestBody": { "type": "application/json", "data": "<JSON 字符串>" },   // 可选
        "preProcessors": [PROC], "postProcessors": [PROC] }                       // 可选
    },
    { // customHttp：不关联接口定义的临时请求；path 是完整 URL（query 并入，路径参数替换）
      "id": "step-2", "number": 2, "name": "x", "type": "customHttp",
      "customHttpRequest": { "id": 0, "name": "x", "path": "http://host/orders/{{order_id}}?a=1",
        "method": "get", "folderId": 0, "projectId": 789,
        "parameters": { "path": [], "query": [], "header": [PRM], "cookie": [] },
        "requestBody": { "type": "none", "data": "" },
        "preProcessors": [], "postProcessors": [PROC],
        "auth": {}, "advancedSettings": {}, "commonParameters": {} }
    }
  ]
}
```

## endpoint-update（serverId 绑定等小修）

```jsonc
{ "serverId": "default" }   // OpenAPI 导入后 serverId 为空会导致运行时 baseUrl 解析为 http:///path；
                            // sync-apifox.mjs 已自动 fixup；手动：apifox endpoint update <id> --file <path>
```

## environment-update（baseUrls 对齐）

```jsonc
{ "baseUrl": "http://localhost:8080", "baseUrls": { "default": "http://localhost:8080", "777": "http://localhost:8080" } }
// 键 = default + 所有模块 server id（project settings get 可查）；sync-apifox.mjs 的 syncEnvironment 已自动处理
```

## 通用提醒

- `update` 不是 JSON Patch：数组/嵌套对象整组替换——先 `get` 完整结构再改。
- `cli-schema validate` 不接受 `--project`（本地校验）。
- Windows 下 JSON 文件必须无 BOM（见 pitfalls #32）。
