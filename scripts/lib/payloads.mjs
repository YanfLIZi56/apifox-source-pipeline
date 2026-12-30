/**
 * design → Apifox payload 的共享渲染辅助（渲染器，不做任何写入判断）。
 * 判断全部在 design 文件里；本模块只做无判断的格式转换：
 *   - {{变量}} 不解析（运行期替换）
 *   - httpStatus → httpCode 的 subject 换算
 *   - 断言/提取器 → 扁平 processor 结构（带稳定 id）
 *   - raw 透传块原样拷贝（逃生舱）
 * 遇到不认识的结构一律抛错（响亮失败），绝不静默降级。
 */

export const KNOWN_RAW_KEYS = new Set(['preProcessors', 'postProcessors']);

/** 响亮失败：打印 offending 结构后退出，让 agent 修 design 或单独手写该条 payload */
export function loudDie(message, detail) {
  console.error(`✗ ${message}`);
  if (detail !== undefined) {
    console.error('  offending 结构：');
    console.error('  ' + JSON.stringify(detail, null, 2).split('\n').join('\n  '));
  }
  console.error('  修正 design 后重跑，或为该条目手写 payload（脚本只做渲染，不代为判断）。');
  process.exit(1);
}

/** 解析 preScript 声明：优先 design.scripts 映射键，否则视为内联脚本文本 */
export function resolveScript(design, ref) {
  if (typeof ref !== 'string' || !ref.trim()) return null;
  const mapped = design?.scripts?.[ref];
  if (typeof mapped === 'string' && mapped.trim()) return mapped;
  return ref;
}

export function buildAssertion(a, idx) {
  if (!a || typeof a !== 'object' || !a.comparison) loudDie(`断言缺少 comparison`, a);
  const subject = a.subject === 'httpStatus' ? 'httpCode' : a.subject;
  if (!subject) loudDie(`断言缺少 subject`, a);
  const data = {
    name: a.name || `断言${idx + 1}: ${subject} ${a.comparison} ${a.path || a.value || ''}`,
    subject,
    comparison: a.comparison,
    path: a.path != null ? String(a.path) : '',
  };
  if (a.value !== undefined) data.value = String(a.value);
  if (Array.isArray(a.multipleValue)) data.multipleValue = a.multipleValue.map(String);
  data.extractSettings = { expression: '', continueExtractorSettings: { isContinueExtractValue: false } };
  return { id: `post.${idx}.assertion`, type: 'assertion', data, defaultEnable: true, enable: true };
}

export function buildExtractor(e, idx) {
  if (!e || typeof e !== 'object' || !e.variable || !e.subject || !e.expression) {
    loudDie(`提取器缺少 variable / subject / expression`, e);
  }
  const variableType = e.scope === 'globals' ? 'globals' : (e.variableType || 'local');
  const data = {
    variableName: e.variable,
    variableType,
    subject: e.subject,
    expression: e.expression,
    extractSettings: { expression: e.expression, continueExtractorSettings: { isContinueExtractValue: false } },
  };
  if (variableType === 'globals' && !data.shareScope) data.shareScope = 'PROJECT';
  return { id: `post.extractor.${idx}`, type: 'extractor', data, defaultEnable: true, enable: true };
}

export function buildCustomScript(script, id) {
  return { id, type: 'customScript', data: script, defaultEnable: true, enable: true };
}

/** design 的 request.{path,query,headers,cookies} → 参数组（file 类型仅限 multipart） */
export function paramArrays(request, opts = {}) {
  const req = request || {};
  const out = { path: [], query: [], header: [], cookie: [] };
  let i = 0;
  for (const [name, value] of Object.entries(req.path || {})) out.path.push({ id: `p${i++}`, name, value: String(value), type: 'string', enable: true });
  for (const [name, value] of Object.entries(req.query || {})) out.query.push({ id: `q${i++}`, name, value: String(value), type: 'string', enable: true });
  for (const [name, value] of Object.entries(req.headers || {})) out.header.push({ id: `h${i++}`, name, value: String(value), type: 'string', enable: true });
  for (const [name, value] of Object.entries(req.cookies || {})) out.cookie.push({ id: `c${i++}`, name, value: String(value), type: 'string', enable: true });
  if (opts.skipQuery) out.query = []; // customHttp：query 由调用方并入 URL（CLI 对 parameters.query 的展开不可靠）
  return out;
}

/** requestBody 渲染；file 类型字段（multipart）走 parameters */
export function buildRequestBody(body) {
  if (body === undefined || body === null) return { type: 'none', data: '' };
  if (typeof body === 'string') return { type: 'application/json', data: body };
  return { type: 'application/json', data: JSON.stringify(body, null, 2) };
}

/** raw 透传块校验+拷贝：只允许已知键，原样返回（不解释内容） */
export function passThroughRaw(raw, where) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) loudDie(`${where}: raw 必须是对象`, raw);
  for (const k of Object.keys(raw)) {
    if (!KNOWN_RAW_KEYS.has(k)) loudDie(`${where}: raw 不支持键 "${k}"（仅 ${[...KNOWN_RAW_KEYS].join('/')}；其他 processor 请用 design 语义字段表达）`, raw);
    if (!Array.isArray(raw[k])) loudDie(`${where}: raw.${k} 必须是数组（processor 列表）`, raw[k]);
  }
  return JSON.parse(JSON.stringify(raw));
}

/** 合并生成 processors 与 raw 透传 processors（raw 追加在后） */
export function mergeProcessors(generated, raw, key) {
  const extra = raw[key];
  if (!Array.isArray(extra) || !extra.length) return generated;
  const merged = [...generated];
  for (const p of extra) {
    if (!p || typeof p !== 'object' || !p.type) loudDie(`raw.${key} 内存在无 type 的 processor（原样拷贝失败）`, p);
    merged.push(JSON.parse(JSON.stringify(p)));
  }
  return merged;
}
