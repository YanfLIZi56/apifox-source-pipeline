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

/** 解析 --flag、--key value、--key=value 与位置参数 */
export function parseArgs(argv) {
  const flags = new Set();
  const opts = {};
  const pos = [];
  const valueFlags = new Set(['workspace', 'out', 'baseline', 'old', 'new', 'format']);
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
