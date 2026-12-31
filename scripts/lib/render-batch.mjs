import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readJson, writeJson } from './common.mjs';

const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const manifest = dir => path.join(dir, '.render-batch');

export function beginBatch(ws, dir, kind) {
  fs.mkdirSync(dir, { recursive: true });
  const inputs = new Map();
  const include = file => inputs.set(path.relative(ws, file), digest(file));
  include(path.join(ws, 'config.json'));
  include(path.join(ws, 'spec/endpoint-map.json'));
  const entries = [];
  const ids = new Set(), names = new Set();
  writeJson(manifest(dir), { incomplete: true });
  return {
    include,
    add(id, filename, payload) {
      if (typeof id !== 'string' || !id.trim() || ids.has(id) || names.has(filename.toLowerCase())) {
        throw new Error(`designId 为空、重复或文件名冲突：${id} / ${filename}`);
      }
      ids.add(id);
      names.add(filename.toLowerCase());
      const file = path.join(dir, filename);
      writeJson(file, payload);
      entries.push({ id, filename, hash: digest(file) });
    },
    finish() {
      writeJson(manifest(dir), { kind, inputs: Object.fromEntries(inputs), entries });
      console.log(`已生成 ${entries.length} 个 ${kind} payload -> ${dir}；确认后用 apply-payloads.mjs 写入`);
    },
  };
}

export function readBatch(ws, target, kind) {
  const dir = fs.statSync(target).isDirectory() ? target : path.dirname(target);
  const batch = readJson(manifest(dir));
  if (batch.kind !== kind || Object.entries(batch.inputs).some(([file, hash]) => digest(path.resolve(ws, file)) !== hash)) {
    throw new Error(`${kind} 清单不完整或配置、映射、设计已变更，请重新渲染`);
  }
  const selected = batch.entries.filter(entry => target === dir || path.basename(target) === entry.filename);
  if (!selected.length) throw new Error(`${kind} 未选中本轮产物`);
  return selected.map(({ id, filename, hash }) => {
    const file = path.join(dir, filename);
    if (path.basename(filename) !== filename || digest(file) !== hash) throw new Error(`产物已变更：${filename}，请重新渲染`);
    return { id, file, payload: readJson(file) };
  });
}
