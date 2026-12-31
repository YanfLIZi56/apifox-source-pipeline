import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

export const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
export const SCRIPTS_DIR = path.resolve(__dirname, '..');
export const SKILL_ROOT = path.resolve(SCRIPTS_DIR, '..');

export function readJson(file, fallback = undefined) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (fallback !== undefined) return fallback;
    throw new Error(`无法读取 JSON ${file}: ${e.message}`);
  }
}
/** 原子写文本：同目录临时文件 + rename，避免中途崩溃留下半截 JSON */
export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    throw e;
  }
}
export function writeJson(file, obj) {
  writeText(file, JSON.stringify(obj, null, 2) + '\n');
}
export function exists(file) { return fs.existsSync(file); }

export function scenarioFiles(ws) {
  const dir = path.join(ws, 'scenarios');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => /^design(?:-.+)?\.json$/.test(name))
    .sort().map(name => `scenarios/${name}`);
}

/** 解析 --flag、--key value、--key=value 与位置参数 */
export function parseArgs(argv) {
  const flags = new Set();
  const opts = {};
  const pos = [];
  const valueFlags = new Set(['workspace', 'out', 'baseline', 'old', 'new', 'format', 'cases', 'scenarios']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) opts[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const key = a.slice(2);
        if (valueFlags.has(key) && argv[i + 1] && !argv[i + 1].startsWith('--')) opts[key] = argv[++i];
        else flags.add(key);
      }
    } else pos.push(a);
  }
  const workspace = path.resolve(opts.workspace || pos.find((p) => !p.endsWith('.json')) || '.apifox-agent');
  return { flags, opts, pos, workspace };
}

export function loadSchemas() {
  const dir = path.join(SKILL_ROOT, 'schemas');
  const out = {};
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.schema.json')) out[name.replace('.schema.json', '')] = readJson(path.join(dir, name));
  }
  return out;
}

/** 从任意嵌套结构中收集 {{变量}} 模板名（忽略 {{$...}} 内置变量） */
export function collectTemplates(value, out = new Set()) {
  if (typeof value === 'string') {
    for (const m of value.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
      const name = m[1].trim();
      if (name && !name.startsWith('$')) out.add(name);
    }
  } else if (Array.isArray(value)) {
    for (const v of value) collectTemplates(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectTemplates(v, out);
  }
  return out;
}

/** Apifox CLI stdout 可能混入 warning/提示，截取第一个 { 到最后一个 } 再 JSON.parse */
export function parseLooseJson(raw) {
  if (typeof raw !== 'string') return null;
  const a = raw.indexOf('{'); const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(raw.slice(a, b + 1)); } catch { return null; }
}

export function nonEmptyStringArray(arr) {
  return Array.isArray(arr) && arr.length > 0 && arr.every((s) => typeof s === 'string' && s.trim().length > 0);
}

/**
 * 解析 field-analysis 的差分表示（改进 3）：
 *   - 操作字段继承 inventory 模型字段属性（type/format/nullable/description←notes/evidence←sourceRef），操作只写例外
 *   - exclusionDefaults（"_global" 或按模型名）为所有操作提供默认排除；操作级 excluded 只写差异
 *   - include 优先于默认排除（逃生舱：某个操作确实用到默认排除的字段时，写进 fields 即可）
 * 返回 { ops: Map<operationKey, {fields, excludedNames}>, defaultIssues: string[] }
 * 绝对式（老格式）输入同样兼容：显式属性覆盖继承，无 defaults 声明时行为与旧版一致。
 */
export function resolveFieldAnalysis(inventory, fieldAnalysis) {
  const models = (inventory && typeof inventory.models === 'object') ? inventory.models : {};
  const endpoints = Array.isArray(inventory?.endpoints) ? inventory.endpoints : [];
  const modelByOp = new Map();
  for (const ep of endpoints) {
    if (ep?.requestBody?.model) modelByOp.set(ep.operationKey, ep.requestBody.model);
  }
  const defaultsRaw = (fieldAnalysis && typeof fieldAnalysis.exclusionDefaults === 'object') ? fieldAnalysis.exclusionDefaults : {};
  const defaultIssues = [];
  const readDefaults = (key) => {
    const list = defaultsRaw[key];
    return Array.isArray(list) ? list.filter((e) => e && typeof e === 'object' && typeof e.name === 'string' && e.name) : [];
  };
  const globalDefaults = readDefaults('_global');
  for (const key of Object.keys(defaultsRaw)) {
    if (key !== '_global' && !models[key]) { defaultIssues.push(`exclusionDefaults: 未知模型键 "${key}"（不在 inventory.models 中）`); continue; }
    const seen = new Set();
    for (const e of readDefaults(key)) {
      if (seen.has(e.name)) defaultIssues.push(`exclusionDefaults.${key}: 字段 ${e.name} 重复`);
      seen.add(e.name);
      if (!nonEmptyStringArray(e.evidence)) defaultIssues.push(`exclusionDefaults.${key}: 字段 ${e.name} 缺少 evidence`);
      if (key !== '_global' && !models[key].fields?.some((f) => f.name === e.name)) defaultIssues.push(`exclusionDefaults.${key}: 字段 ${e.name} 不在模型 ${key} 的字段中`);
    }
  }
  const defaultsFor = (modelName) => {
    const names = new Set(globalDefaults.map((e) => e.name));
    for (const e of readDefaults(modelName || '')) names.add(e.name);
    return names;
  };

  const inherit = (f, raw) => {
    const out = { ...f };
    if (out.type === undefined) out.type = raw ? raw.type : 'string';
    if (out.format === undefined && raw?.format) out.format = raw.format;
    if (out.required === undefined) out.required = false;
    // required 字段缺省不可空（required ⇒ 非空）；可选字段继承模型可空性
    if (out.nullable === undefined) out.nullable = out.required === true ? false : (raw ? !!raw.nullable : false);
    if (out.description === undefined) out.description = raw?.notes || '';
    if (out.example === undefined && raw?.example !== undefined) out.example = raw.example;
    if (out.model === undefined && raw?.model) out.model = raw.model;
    if (out.items === undefined && raw?.items) out.items = raw.items;
    if (out.evidence === undefined && raw?.sourceRef) out.evidence = [raw.sourceRef];
    return out;
  };
  const resolveFields = (fields, modelName) => {
    if (!Array.isArray(fields)) return [];
    const model = modelName ? models[modelName] : null;
    const rawMap = model ? new Map((model.fields || []).map((x) => [x.name, x])) : null;
    return fields.map((f) => {
      if (!f || typeof f !== 'object' || !f.name) return f;
      const raw = rawMap ? (rawMap.get(f.name) || null) : null;
      const out = inherit(f, raw);
      if (out.type === 'object' && Array.isArray(f.fields)) out.fields = resolveFields(f.fields, f.model || raw?.model || null);
      if (out.type === 'array' && f.items && Array.isArray(f.items.fields)) {
        out.items = { ...f.items, fields: resolveFields(f.items.fields, f.items.model || raw?.items?.model || null) };
      }
      return out;
    });
  };

  const ops = new Map();
  for (const op of (Array.isArray(fieldAnalysis?.operations) ? fieldAnalysis.operations : [])) {
    if (!op || typeof op !== 'object' || !op.operation) continue;
    const modelName = op.model || modelByOp.get(op.operation) || null;
    const defNames = defaultsFor(modelName);
    const opExcludedNames = new Set();
    for (const e of (Array.isArray(op.excluded) ? op.excluded : [])) {
      if (e && typeof e === 'object' && typeof e.name === 'string') opExcludedNames.add(e.name);
    }
    const excludedNames = new Set([...defNames, ...opExcludedNames]);
    ops.set(op.operation, { fields: resolveFields(op.fields, modelName), excludedNames, defaultsNames: defNames, opExcludedNames, modelName });
  }
  return { ops, defaultIssues, defaultsFor };
}

export function printErrors(title, errors, warnings = []) {
  if (errors.length) {
    console.log(`\n✗ ${title}：${errors.length} 个错误`);
    errors.forEach((e, i) => console.log(`  ${i + 1}. ${e}`));
  }
  if (warnings.length) {
    console.log(`\n⚠ 警告 ${warnings.length} 条：`);
    warnings.forEach((w, i) => console.log(`  ${i + 1}. ${w}`));
  }
}
