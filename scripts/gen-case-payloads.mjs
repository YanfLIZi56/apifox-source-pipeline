#!/usr/bin/env node
/**
 * Phase 5 渲染器：tests/design.json → apifox test-case-create payload 文件。
 *
 * 渲染器不是决策器：测哪些接口、断言什么、提取什么变量全部由 design 决定；
 * 本脚本只做无判断转换（endpoint-id 查表、分类 ID 查表、httpStatus→httpCode、
 * requestBody JSON 化、processor 结构化）。create/update/validate/run 由 agent 执行。
 *
 * 逃生舱：
 *   - tc.preScript：字符串 = design.scripts 映射键 或 内联脚本文本（判断归 design）
 *   - tc.raw：{ preProcessors, postProcessors } 原样透传（脚本不认识的 processor 写这里）
 *   - 遇未知结构响亮失败并打印 offending 条目，绝不静默降级
 *
 * 用法: node gen-case-payloads.mjs [.apifox-agent] [--out <dir>]
 * 输出: <out>/test-case-create/<caseId>.json（默认 <ws>/tmp/test-case-create/）
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, readJson, resolveFieldAnalysis } from './lib/common.mjs';
import { loudDie, resolveScript, buildAssertion, buildExtractor, buildCustomScript, paramArrays, buildRequestBody, passThroughRaw, mergeProcessors } from './lib/payloads.mjs';

const CATEGORY_KEYS = ['positive', 'negative', 'boundary', 'security', 'other'];

function main() {
  const { workspace: WS, opts } = parseArgs(process.argv.slice(2));
  const config = readJson(path.join(WS, 'config.json'));
  const design = readJson(path.join(WS, 'tests/design.json'));
  const endpointMap = readJson(path.join(WS, 'spec/endpoint-map.json'));
  const PROJECT = config.apifox?.projectId;
  if (!PROJECT) loudDie('config.json 缺少 apifox.projectId');
  const categories = config.apifox?.categories || {};

  const outDir = path.resolve(opts.out || path.join(WS, 'tmp', 'test-case-create'));
  fs.mkdirSync(outDir, { recursive: true });

  const results = [];
  for (const tc of design.testCases || []) {
    if (!tc || typeof tc !== 'object' || !tc.id) loudDie('design.testCases 存在无 id 的条目', tc);
    const where = `tests/design.json ${tc.id}`;
    const apiDetailId = endpointMap[tc.operation];
    if (!apiDetailId) loudDie(`${where}: endpoint-map 中找不到 ${tc.operation}（先完成同步生成 spec/endpoint-map.json）`, tc.operation);
    const categoryId = categories[tc.category];
    if (!categoryId) loudDie(`${where}: config.apifox.categories 缺少 "${tc.category}" 的分类 ID（先运行 apifox test-case category --project ${PROJECT} 获取并写入 config）`, tc.category);

    const method = tc.operation.split(' ')[0].toLowerCase();
    const urlPath = tc.operation.split(' ')[1];
    const raw = passThroughRaw(tc.raw, where);

    const payload = {
      name: tc.name,
      categoryId,
      apiDetailId,
      method,
      path: urlPath,
      parameters: paramArrays(tc.request),
      commonParameters: {},
      requestBody: buildRequestBody(tc.request?.body),
      preProcessors: [],
      postProcessors: [],
    };

    const script = resolveScript(design, tc.preScript);
    if (script) payload.preProcessors.push(buildCustomScript(script, 'pre.0.customScript'));

    const asserts = [];
    if (tc.expect?.httpStatus !== undefined) {
      asserts.push(buildAssertion({ subject: 'httpStatus', comparison: 'equal', value: tc.expect.httpStatus, name: `HTTP 状态码 ${tc.expect.httpStatus}` }, -1));
    }
    (tc.expect?.assertions || []).forEach((a, i) => asserts.push(buildAssertion(a, i)));
    (tc.extract || []).forEach((e, i) => asserts.push(buildExtractor(e, i)));
    payload.preProcessors = mergeProcessors(payload.preProcessors, raw, 'preProcessors');
    payload.postProcessors = mergeProcessors(asserts, raw, 'postProcessors');

    const file = path.join(outDir, `${tc.id.replace(/[^a-zA-Z0-9_.-]/g, '_')}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
    results.push({ id: tc.id, file, apiDetailId, categoryId });
  }

  console.log(`已生成 ${results.length} 个 test-case-create payload -> ${outDir}`);
  for (const r of results) console.log(`  ${r.id}  endpoint=${r.apiDetailId}  category=${r.categoryId}  ${path.basename(r.file)}`);
  console.log('后续步骤（判断与执行归 agent）：');
  console.log('  apifox cli-schema validate test-case-create --file <payload>');
  console.log(`  apifox test-case create --project ${PROJECT} [--branch <branch>] --file <payload>   # 同名用例先 list 再 update`);
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
