#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs, readJson, writeJson, writeText } from './lib/common.mjs';
import { validateWorkspace } from './validate.mjs';

const { workspace, flags } = parseArgs(process.argv.slice(2));
const cacheFile = path.join(workspace, 'tmp/source-index.json');
const reportFile = path.join(workspace, 'tmp/source-impact.json');
const focusFile = path.join(workspace, 'tmp/source-focus.json');
const digest = data => createHash('sha256').update(data).digest('hex');

function scan(root) {
  const git = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', '.'],
    { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (git.status !== 0) throw new Error('无法列出 Git 工作树');
  const files = new Map();
  for (const name of git.stdout.split('\0').filter(Boolean)) {
    const file = path.join(root, name);
    if (file.startsWith(workspace + path.sep)) continue;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw new Error(`不能索引非普通文件 ${name}`);
    files.set(name, digest(fs.readFileSync(file)));
  }
  if (!files.size) throw new Error('源码目录为空');
  return files;
}

function dependencies({ inventory, auth, fieldAnalysis }, files) {
  const basenames = new Map(), index = new Map(), missing = new Set();
  for (const file of files.keys()) {
    const name = path.posix.basename(file);
    basenames.set(name, basenames.has(name) ? null : file);
  }
  const fields = new Map(fieldAnalysis.operations.map(op => [op.operation, op]));
  const endpoints = new Map(inventory.endpoints.map(endpoint => [endpoint.operationKey, endpoint]));
  const context = new Map();
  const defaults = fieldAnalysis.exclusionDefaults || {};
  function resolve(ref) {
    const name = ref.replace(/:\d+(?:-\d+)?$/, '').replaceAll('\\', '/').replace(/^\.\//, '');
    if (name.includes('/')) return files.has(name) ? name : null;
    return basenames.get(name);
  }
  for (const ep of inventory.endpoints) {
    const key = ep.operationKey;
    const models = new Set();
    const schemes = new Set();
    context.set(key, { models, schemes });
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      if (node.model && !models.has(node.model)) {
        models.add(node.model);
        const model = inventory.models[node.model];
        if (!model) missing.add(`model:${node.model}`);
        if (model?.source) visit({ sourceRef: model.source });
        visit(model);
        visit(defaults[node.model]);
        visit(defaults._global);
      }
      for (const [prop, value] of Object.entries(node)) {
        if (['sourceRef', 'sourceRefs', 'evidence', 'dependencies'].includes(prop)) {
          for (const ref of [value].flat()) {
            const file = typeof ref === 'string' && resolve(ref);
            if (!file) missing.add(String(ref));
            else {
              if (!index.has(file)) index.set(file, new Set());
              index.get(file).add(key);
            }
          }
        } else visit(value);
      }
    }
    visit(ep);
    visit(fields.get(key));
    for (const scheme of auth.schemes) {
      const issuer = scheme.issuedBy?.includes(key);
      if (issuer || ep.authSchemeId === scheme.id) {
        schemes.add(scheme.id);
        visit(scheme);
      }
      if (ep.authSchemeId === scheme.id) {
        for (const op of scheme.issuedBy || []) {
          visit(endpoints.get(op));
          visit(fields.get(op));
        }
      }
    }
  }
  function focus(operations, changed) {
    const selected = new Set(operations);
    const models = new Set();
    const schemes = new Set();
    for (const key of selected) {
      const related = context.get(key);
      for (const name of related.models) models.add(name);
      for (const id of related.schemes) schemes.add(id);
      const authId = endpoints.get(key).authSchemeId;
      const scheme = auth.schemes.find(item => item.id === authId);
      for (const issuer of scheme?.issuedBy || []) selected.add(issuer);
    }
    return {
      changed, operations,
      endpoints: [...selected].map(key => endpoints.get(key)),
      models: Object.fromEntries([...models].map(name => [name, inventory.models[name]])),
      fields: [...selected].filter(key => fields.has(key)).map(key => fields.get(key)),
      exclusionDefaults: Object.fromEntries(Object.entries(defaults).filter(([name]) => name === '_global' || models.has(name))),
      schemes: auth.schemes.filter(scheme => schemes.has(scheme.id)),
    };
  }
  return { index, missing: [...missing], focus };
}

function main() {
  const validated = validateWorkspace(workspace, { quiet: true });
  const { config, inventory, auth, fieldAnalysis, errors } = validated;
  if (errors.length) throw new Error(`校验失败 ${errors.length} 项：${errors[0]}`);
  const root = path.resolve(workspace, '..', config.project.sourceRoot);
  const analysis = digest(JSON.stringify([root, config, inventory, auth, fieldAnalysis]));
  const files = scan(root);
  const { index, missing, focus } = dependencies(validated, files);
  const keys = inventory.endpoints.map(ep => ep.operationKey);
  if (!keys.length) throw new Error('没有可索引接口');
  if (flags.has('record')) {
    if (missing.length) throw new Error(`无法定位 ${missing.length} 条证据：${missing.slice(0, 3).join('、')}`);
    writeJson(cacheFile, { version: 1, analysis, files: Object.fromEntries(files) });
    writeJson(focusFile, null);
    writeJson(reportFile, { mode: 'recorded', total: keys.length });
    console.log(`已记录 ${keys.length} 个接口 / ${index.size} 个依赖文件`);
    return;
  }
  const cache = readJson(cacheFile, null);
  const before = new Map(Object.entries(cache?.files || {}));
  const changed = [...new Set([...files.keys(), ...before.keys()])].filter(name => files.get(name) !== before.get(name));
  const unknown = changed.filter(name => !files.has(name) || !before.has(name) || !index.has(name));
  const reason = missing.length ? '证据缺失或重名' : cache?.version !== 1 ? '未记录基线'
    : cache.analysis !== analysis ? '配置或分析已变化' : unknown.length ? '新增、删除或未映射文件变化' : null;
  const operations = reason ? keys : [...new Set(changed.flatMap(name => [...index.get(name)]))];
  const mode = reason ? 'full' : operations.length ? 'partial' : 'hit';
  writeText(focusFile, JSON.stringify(mode === 'partial' ? focus(operations, changed) : null));
  writeJson(reportFile, { mode, reason, total: keys.length, operations, changed, unknown, missing });
  const sample = reason || operations.slice(0, 5).join('、');
  console.log(`${mode} ${operations.length}/${keys.length} ${sample} | tmp/${mode === 'partial' ? 'source-focus' : 'source-impact'}.json`);
}

try { main(); } catch (error) {
  writeJson(focusFile, null);
  writeJson(reportFile, { mode: 'full', reason: error.message });
  console.error(`full：${error.message}；需全量复核，未记录基线`);
  process.exitCode = 1;
}
