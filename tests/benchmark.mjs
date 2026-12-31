#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { SKILL_ROOT, readJson, writeJson } from '../scripts/lib/common.mjs';

const baseline = 'c953f92';
const previousVersion = '33fa3e1';
const tokenizer = process.argv[2] && createRequire(import.meta.url)(path.resolve(process.argv[2])).getEncoding('o200k_base');
const measure = text => tokenizer ? tokenizer.encode(text).length : text.length;
const lengths = new Map();
function requiredReading(previous, references) {
  const files = new Set(['SKILL.md', ...references.map(name => `references/${name}.md`)]);
  let count = 0;
  for (const file of files) {
    const key = `${previous}:${file}`;
    if (!lengths.has(key)) {
      const text = previous
        ? execFileSync('git', ['show', `${previous}:${file}`], { cwd: SKILL_ROOT, encoding: 'utf8' })
        : fs.readFileSync(path.join(SKILL_ROOT, file), 'utf8');
      const normalized = text.replaceAll('\r\n', '\n');
      lengths.set(key, measure(normalized));
    }
    count += lengths.get(key);
  }
  return count;
}

function compare(name, before, after) {
  const oldSize = requiredReading(baseline, before);
  const previousSize = requiredReading(previousVersion, after);
  const newSize = requiredReading(false, after);
  console.log(`${name}: ${oldSize} -> ${previousSize} -> ${newSize} (累计 -${((1 - newSize / oldSize) * 100).toFixed(1)}%，本轮 -${((1 - newSize / previousSize) * 100).toFixed(1)}%)`);
}
console.log(`LF 指令${tokenizer ? ' token (o200k_base)' : '字符'} ${baseline} -> ${previousVersion} -> 当前；不计可选排障、源码、工具调用和回复，不等同整轮模型 token`);
const analysis = ['source-analysis', 'auth-analysis', 'dto-field-analysis', 'openapi-contract'];
const original = ['preflight', ...analysis, 'description-style'];
compare('入口', [], []);
compare('只补用例', ['preflight', 'test-design', 'failure-triage', 'cli-schema-cheatsheet'], ['test-design']);
compare('只补场景', ['preflight', 'scenario-design', 'cli-schema-cheatsheet'], ['scenario-design']);
compare('离线编译与源码分析', original, analysis);
compare('首次文档同步', [...original, 'incremental-sync'], [...analysis, 'incremental-sync']);
compare('增量同步（需重分析）', [...original, 'incremental-sync'], [...analysis, 'incremental-sync']);
compare('增量同步（索引命中）', [...original, 'incremental-sync'], ['incremental-sync']);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apifox-impact-bench-'));
try {
  const workspace = path.join(root, '.apifox-agent');
  const sample = path.join(SKILL_ROOT, 'tests/fixtures/sample/.apifox-agent');
  const run = (...args) => execFileSync(process.execPath, [path.join(SKILL_ROOT, 'scripts/source-impact.mjs'), workspace, ...args],
    { cwd: root, encoding: 'utf8' }).trim();
  const report = () => readJson(path.join(workspace, 'tmp/source-impact.json'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const generatedAt = '2026-01-01T00:00:00Z';
  const endpoints = Array.from({ length: 1000 }, (_, index) => {
    const file = `route-${index}.js`;
    fs.writeFileSync(path.join(root, file), `export const route = '/items/${index}';\n`);
    return { operationKey: `GET /items/${index}`, method: 'GET', path: `/items/${index}`, summary: `Item ${index}`, tag: 'Items', sourceRefs: [`${file}:1`] };
  });
  writeJson(path.join(workspace, 'config.json'), readJson(path.join(sample, 'config.json')));
  writeJson(path.join(workspace, 'analysis/inventory.json'), { generatedAt, models: {}, endpoints });
  writeJson(path.join(workspace, 'analysis/auth-analysis.json'), { generatedAt, schemes: [] });
  writeJson(path.join(workspace, 'analysis/field-analysis.json'), { generatedAt, operations: [] });
  run('--record');
  const hit = run();
  assert.equal(report().mode, 'hit');
  fs.appendFileSync(path.join(root, 'route-42.js'), 'export const version = 2;\n');
  const partial = run();
  assert.deepEqual(report().operations, ['GET /items/42']);
  const focusText = fs.readFileSync(path.join(workspace, 'tmp/source-focus.json'), 'utf8');
  const focus = JSON.parse(focusText);
  assert.deepEqual(focus.endpoints, [endpoints[42]]);
  assert.deepEqual(focus.changed, ['route-42.js']);
  const full = measure(JSON.stringify({ endpoints, models: {}, schemes: [], fields: [] }));
  const scoped = measure(focusText);
  console.log(`合成独立路由，复核范围：${hit} (${hit.length} 字符)；${partial} (${partial.length} 字符)`);
  console.log(`合成数据，紧凑 JSON 全量 vs 局部（${tokenizer ? 'token' : '字符'}）：${full} -> ${scoped} (${(full / scoped).toFixed(1)}x)，仅比较分析数据量，不是旧版实耗`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
