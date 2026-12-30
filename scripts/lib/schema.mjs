/**
 * apifox-source-pipeline 内置的极简 JSON Schema 校验器（零依赖）。
 * 只实现本 skill schemas/ 用到的 JSON Schema 子集：
 *   $ref(本地 #/...)、type、const、enum、minLength、pattern、minimum、minItems、
 *   required、properties、additionalProperties、items。
 * 不是通用校验器；如需完整能力可自行接入 ajv 等实现。
 */
function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`不支持的 $ref: ${ref}`);
  return ref.slice(2).split('/').reduce((cur, part) => {
    if (cur == null) return undefined;
    return cur[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }, root);
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}
function matchesType(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}
function deepEqual(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

export function validateSchema(data, schema, rootSchema = schema, path = '$') {
  const errors = [];
  function check(value, rawSchema, p) {
    if (!rawSchema) return;
    let s = rawSchema;
    if (s.$ref) s = resolveRef(rootSchema, s.$ref) || {};
    if (s.type) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      if (!types.some((t) => matchesType(value, t))) {
        errors.push(`${p}: 类型应为 ${types.join('|')}，实际为 ${typeOf(value)}`);
        return;
      }
    }
    if (s.const !== undefined && !deepEqual(value, s.const)) errors.push(`${p}: 值必须等于 ${JSON.stringify(s.const)}`);
    if (s.enum && !s.enum.some((e) => deepEqual(e, value))) errors.push(`${p}: 值不在允许范围 ${JSON.stringify(s.enum)} 内（实际 ${JSON.stringify(value)}）`);
    if (typeof value === 'string') {
      if (s.minLength != null && value.length < s.minLength) errors.push(`${p}: 字符串长度至少 ${s.minLength}`);
      if (s.pattern && !new RegExp(s.pattern).test(value)) errors.push(`${p}: 不匹配正则 ${s.pattern}`);
    }
    if (typeof value === 'number' && s.minimum != null && value < s.minimum) errors.push(`${p}: 不能小于 ${s.minimum}`);
    if (Array.isArray(value)) {
      if (s.minItems != null && value.length < s.minItems) errors.push(`${p}: 至少需要 ${s.minItems} 个元素`);
      if (s.items) value.forEach((item, i) => check(item, s.items, `${p}[${i}]`));
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (Array.isArray(s.required)) for (const k of s.required) if (!(k in value)) errors.push(`${p}: 缺少必填字段 ${k}`);
      const props = s.properties || {};
      for (const [k, v] of Object.entries(value)) {
        if (k in props) check(v, props[k], `${p}.${k}`);
        else if (s.additionalProperties && typeof s.additionalProperties === 'object') check(v, s.additionalProperties, `${p}.${k}`);
        else if (s.additionalProperties === false) errors.push(`${p}: 不允许的额外字段 ${k}`);
      }
    }
  }
  check(data, schema, path);
  return errors;
}
