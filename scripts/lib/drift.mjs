/**
 * Drift 检测核心库：规范化 + 哈希 + 六态分类 + diff 报告。
 *
 * 设计约定（定稿，勿改动语义）：
 *   - 比较永远在「规范化形态」上做精确匹配，不做模糊容忍。
 *   - 快照基线是「同步成功后的云端导出」，绝不是 spec/openapi.json
 *     （Apifox import 会改写契约形态，拿 spec 当基线会系统性误报）。
 *
 * 剥离清单（此类人工修改检测不到，见 references/incremental-sync.md 的盲区说明）：
 *   1. x-apifox-* 扩展（含 x-apifox-orders / x-apifox-ignore-properties / x-apifox-ordering）
 *      → 属性在 UI 里的显示顺序调整、字段显隐配置不可检出；
 *   2. x-apifox-status → 接口状态（released/developing/testing/deprecated）人工切换不可检出；
 *   3. x-apifox-folder → 接口在目录间的移动不可检出（tags 仍可检出分组语义变化）；
 *   4. schema 无 type 且 nullable → 双侧统一为 {type:"null"}（Apifox 的等价改写）；
 *   5. 响应 headers 为空对象 → 视为无 headers（import 注入的空壳）；非空 headers 保留可检出；
 *   6. 空 description / 空字符串 example → 视为缺省（import 会补空壳）；
 *   7. 参数级 example 统一字符串化（Apifox 导出会把布尔/数字序列化为字符串）；
 *      盲区：参数 example 的类型变化（1001 → "1001"）不可检出，值变化仍可检出。
 */
import crypto from 'node:crypto';

const STRIP_KEY_RE = /^x-/i;
const CONSTRAINT_KEYS = ['$ref', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems', 'uniqueItems', 'multipleOf', 'default', 'minProperties', 'maxProperties', 'discriminator', 'readOnly', 'writeOnly', 'deprecated'];
export const DRIFT_FIELDS = {
  operation: ['summary', 'description', 'deprecated', 'operationId', 'tags', 'parameters', 'requestBody', 'responses', 'security'],
  parameter: ['name', 'in', 'required', 'description', 'example', 'schema', 'deprecated'],
  requestBody: ['required', 'description', '$ref', 'content'],
  response: ['description', '$ref', 'headers', 'content'],
  media: ['schema', 'description', 'example', 'examples'],
  schema: ['type', 'format', 'nullable', 'description', 'enum', 'required', 'properties', 'items', 'oneOf', 'allOf', 'anyOf', 'not', 'additionalProperties', 'example', ...CONSTRAINT_KEYS],
  normalize: ['x-*', 'tags.order', 'parameters.order', 'nullable.noType', 'description.empty', 'response.headers.empty', 'parameter.example.empty', 'parameter.example.string'],
};

/** 递归排序 key 的稳定序列化（与 key 顺序无关） */
export function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}
export function hashStable(v) {
  return crypto.createHash('sha256').update(stableStringify(v)).digest('hex').slice(0, 16);
}

export function canonicalSchema(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return s === undefined ? null : s;
  const out = {};
  if (s.type !== undefined) out.type = s.type;
  else if (s.nullable === true) out.type = 'null';
  if (s.format !== undefined) out.format = s.format;
  if (s.nullable === true && out.type !== 'null' && s.type !== undefined) out.nullable = true;
  if (typeof s.description === 'string' && s.description !== '') out.description = s.description;
  if (Array.isArray(s.enum)) out.enum = s.enum;
  if (Array.isArray(s.required) && s.required.length) out.required = s.required;
  if (s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)) {
    const props = {};
    for (const k of Object.keys(s.properties)) props[k] = canonicalSchema(s.properties[k]);
    out.properties = props;
  }
  if (s.items !== undefined) out.items = canonicalSchema(s.items);
  for (const key of ['oneOf', 'allOf', 'anyOf']) if (Array.isArray(s[key])) out[key] = s[key].map(canonicalSchema);
  for (const key of ['not', 'additionalProperties']) if (s[key] !== undefined) out[key] = canonicalSchema(s[key]);
  for (const k of CONSTRAINT_KEYS) if (s[k] !== undefined) out[k] = s[k];
  if (s.example !== undefined) out.example = s.example;
  return out;
}

function canonicalParam(p) {
  const out = { name: p.name, in: p.in, required: p.required === true };
  if (typeof p.description === 'string' && p.description !== '') out.description = p.description;
  // 参数级 example 被 Apifox 序列化为字符串（布尔 false → "false"）：双侧统一字符串化；
  // 盲区：参数 example 的类型变化（1001 → "1001"）不可检出，值变化仍可检出
  if (p.example !== undefined && p.example !== '') out.example = String(p.example);
  if (p.schema !== undefined) out.schema = canonicalSchema(p.schema);
  if (p.deprecated === true) out.deprecated = true;
  return out;
}

function canonicalMedia(m) {
  const mo = {};
  if (m.schema !== undefined) mo.schema = canonicalSchema(m.schema);
  if (typeof m.description === 'string' && m.description !== '') mo.description = m.description;
  if (m.example !== undefined) mo.example = m.example;
  if (m.examples && Object.keys(m.examples).length) mo.examples = m.examples;
  return mo;
}

function canonicalResponse(r) {
  const out = { description: typeof r.description === 'string' ? r.description : '' };
  if (r.$ref) out.$ref = r.$ref;
  if (r.headers && typeof r.headers === 'object' && Object.keys(r.headers).length) out.headers = r.headers; // 空对象为 import 注入
  if (r.content && typeof r.content === 'object') {
    const content = {};
    for (const ct of Object.keys(r.content)) {
      const mo = canonicalMedia(r.content[ct] || {});
      if (Object.keys(mo).length) content[ct] = mo;
    }
    if (Object.keys(content).length) out.content = content;
  }
  return out;
}

/** OpenAPI operation → 规范形态（双侧同函数：我们的 spec 与云端导出都过这里） */
export function canonicalOperation(op) {
  if (!op || typeof op !== 'object') return null;
  const out = {
    summary: typeof op.summary === 'string' ? op.summary : '',
    description: typeof op.description === 'string' ? op.description : '',
    deprecated: op.deprecated === true,
  };
  if (typeof op.operationId === 'string' && op.operationId) out.operationId = op.operationId;
  if (Array.isArray(op.tags) && op.tags.length) out.tags = [...op.tags].sort();
  const params = (Array.isArray(op.parameters) ? op.parameters : []).filter((p) => p && p.name).map(canonicalParam);
  params.sort((a, b) => `${a.in}/${a.name}`.localeCompare(`${b.in}/${b.name}`));
  if (params.length) out.parameters = params;
  if (op.requestBody && typeof op.requestBody === 'object') {
    const rb = { required: op.requestBody.required !== false };
    if (op.requestBody.description) rb.description = op.requestBody.description;
    if (op.requestBody.$ref) rb.$ref = op.requestBody.$ref;
    if (op.requestBody.content && typeof op.requestBody.content === 'object') {
      const content = {};
      for (const ct of Object.keys(op.requestBody.content)) content[ct] = canonicalMedia(op.requestBody.content[ct] || {});
      rb.content = content;
    }
    out.requestBody = rb;
  }
  if (op.responses && typeof op.responses === 'object') {
    const responses = {};
    for (const st of Object.keys(op.responses)) responses[st] = canonicalResponse(op.responses[st] || {});
    if (Object.keys(responses).length) out.responses = responses;
  }
  // security：保留 scheme 名，剥离 Apifox 注入的 x-apifox 结构
  out.security = (Array.isArray(op.security) ? op.security : []).map((entry) => {
    const o = {};
    for (const k of Object.keys(entry || {})) if (!STRIP_KEY_RE.test(k)) o[k] = entry[k] === undefined ? [] : entry[k];
    return o;
  });
  return out;
}

const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];

export function normalizeOperationKey(raw) {
  const match = /^([A-Za-z]+)[ \t]+(\/\S*)$/.exec(raw.trim());
  if (!match || !HTTP_METHODS.includes(match[1].toLowerCase())) {
    throw new Error(`无效 operationKey：${raw}，示例 "POST /orders"`);
  }
  return `${match[1].toUpperCase()} ${match[2]}`;
}

export function listOperations(spec) {
  const out = new Map();
  for (const [p, item] of Object.entries((spec && spec.paths) || {})) {
    if (!item || typeof item !== 'object') continue;
    for (const m of HTTP_METHODS) {
      if (!item[m]) continue;
      const key = normalizeOperationKey(`${m} ${p}`);
      if (key !== `${m.toUpperCase()} ${p}` || out.has(key)) throw new Error(`路径不规范或重复：${p}`);
      out.set(key, item[m]);
    }
  }
  return out;
}

export function operationsOf(spec) {
  const ops = listOperations(spec);
  for (const [key, operation] of ops) ops.set(key, canonicalOperation(operation));
  return ops;
}

export function hashesOf(ops) {
  const out = {};
  for (const [k, op] of ops) out[k] = hashStable(op);
  return out;
}

/**
 * 六态分类（delta 内每个接口）。返回 {key, state, forced?, forceType?}
 * state ∈ clean | already-written | drift | conflict-create | conflict-resurrect | new
 */
export const FORCE_TYPE = {
  drift: '覆盖人工修改',
  'conflict-create': '覆盖人工创建',
  'conflict-resurrect': '复活人工删除',
};

export function classifyDelta({ deltaKeys, cloudHashes, snapHashes, expectedHashes, forceKeys, pending = new Set() }) {
  const forced = forceKeys instanceof Set ? forceKeys : new Set(forceKeys || []);
  return deltaKeys.map((key) => {
    const hc = cloudHashes[key] ?? null;
    const hs = snapHashes[key] ?? null;
    const he = expectedHashes[key] ?? null;
    let state;
    if (hc === null) state = hs === null && !pending.has(key) ? 'new' : 'conflict-resurrect';
    else if (hc === he) state = 'already-written';
    else if (hs === null) state = 'conflict-create';
    else if (hc === hs && !pending.has(key)) state = 'clean';
    else state = 'drift';
    const entry = { key, state };
    if (state === 'already-written' && hc === hs) entry.diagnostic = 'no-op-suspected';
    if (forced.has(key) && FORCE_TYPE[state]) {
      entry.forced = true;
      entry.forceType = FORCE_TYPE[state];
    }
    return entry;
  });
}

/** 中止判据（定稿阈值）：返回中止原因数组；空数组 = 可继续 */
export function abortReasons({ classification, deltaKeys, snapHashes, cloudHashes }) {
  const reasons = [];
  const items = classification || [];
  const driftCount = items.filter((c) => c.state === 'drift').length;
  if ((driftCount >= 3 && driftCount > deltaKeys.length * 0.3) || driftCount > 10) {
    reasons.push(`drift 数量异常（${driftCount}/${deltaKeys.length}）：疑似写错目标，请核对 --project 与 --branch`);
  }
  const cleanCount = items.filter((c) => c.state === 'clean').length;
  const writtenCount = items.filter((c) => c.state === 'already-written' && !c.diagnostic).length;
  if (cleanCount > 0 && writtenCount > 0) {
    reasons.push(`检测到上次导入可能部分生效（==快照 ${cleanCount} 个、==期望 ${writtenCount} 个、其余 ${items.length - cleanCount - writtenCount} 个）——单次 import 应全有或全无，请核对云端状态`);
  }
  const snapKeys = Object.keys(snapHashes || {});
  if (snapKeys.length) {
    const missing = snapKeys.filter((k) => !(k in (cloudHashes || {})));
    if (missing.length / snapKeys.length >= 0.3) {
      reasons.push(`快照中 ${missing.length}/${snapKeys.length} 个接口在云端导出中不存在：疑似写错目标，请核对 --project 与 --branch`);
    }
  }
  return reasons;
}

/** 字段级 diff 文本（规范形态），用于 drift 报告 */
export function diffText(a, b, path = '') {
  const lines = [];
  if (stableStringify(a) === stableStringify(b)) return lines;
  if (a === null || a === undefined || b === null || b === undefined || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
    lines.push(`${path || '(root)'}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
    return lines;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) diffText(a[k], b[k], path ? `${path}.${k}` : k).forEach((l) => lines.push(l));
  return lines;
}
