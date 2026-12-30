#!/usr/bin/env node
/**
 * OpenAPI 契约级 diff（通用，已去项目化）
 * 分类 breaking / compatible，供 sync-apifox.mjs 与服务端/CI 复用。
 * CLI: node openapi-diff.mjs <old.json> <new.json> [--json] [--fail-on-breaking]
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const METHODS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];
const CONSTRAINT_KEYS = ['minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'uniqueItems', 'default'];
const stable = (v) => JSON.stringify(v);

export function listOperations(spec) {
  const ops = new Map();
  for (const [p, item] of Object.entries(spec.paths || {})) {
    for (const m of METHODS) if (item && item[m]) ops.set(`${m.toUpperCase()} ${p}`, item[m]);
  }
  return ops;
}

function resolveSchema(spec, schema) {
  let s = schema;
  let guard = 0;
  let refName = null;
  while (s && s.$ref && guard++ < 20) {
    refName = s.$ref.split('/').pop();
    s = spec?.components?.schemas?.[refName];
  }
  return { schema: s || {}, refName };
}

function effectiveType(s) {
  if (!s) return undefined;
  if (s.type) return Array.isArray(s.type) ? s.type.join('|') : s.type;
  if (s.properties || s.additionalProperties !== undefined) return 'object';
  if (s.items) return 'array';
  return undefined;
}

function typeLabel(spec, schema) {
  const { schema: s, refName } = resolveSchema(spec, schema);
  if (!s || typeof s !== 'object') return 'none';
  if (refName && !s.type && !s.properties) return refName;
  if (s.type === 'array') return `array<${typeLabel(spec, s.items)}>`;
  return effectiveType(s) || 'object';
}

function formatValue(v) {
  if (v === undefined) return '未设置';
  const s = JSON.stringify(v);
  return s && s.length > 80 ? s.slice(0, 77) + '...' : s;
}

function fieldLabel(mode, where, isRoot) {
  if (isRoot) return where;
  return `${mode === 'request' ? '请求' : '响应'}字段 ${where}`;
}

/** 递归比较两个 schema；request / response 对必填、可空、枚举的兼容性判断方向不同 */
function diffSchema(oldSpec, newSpec, oldSchema, newSchema, where, mode, changes, seen, depth, isRoot) {
  if (depth > 20) return;
  const oRes = resolveSchema(oldSpec, oldSchema);
  const nRes = resolveSchema(newSpec, newSchema);
  const o = oRes.schema;
  const n = nRes.schema;
  if (oRes.refName && nRes.refName) {
    const key = `${oRes.refName}|${nRes.refName}|${where}`;
    if (seen.has(key)) return;
    seen.add(key);
  }
  const label = fieldLabel(mode, where, isRoot);
  const oType = effectiveType(o);
  const nType = effectiveType(n);
  if (oType && nType && oType !== nType) {
    changes.push({ severity: 'breaking', area: mode === 'request' ? '请求体' : '响应', text: `${label} 类型变化：${oType} → ${nType}` });
    return;
  }

  // nullable：请求侧收紧/放宽与响应侧方向相反
  const oNull = !!o.nullable;
  const nNull = !!n.nullable;
  if (oNull !== nNull) {
    if (mode === 'request') {
      changes.push(!oNull && nNull
        ? { severity: 'compatible', area: '请求体', text: `${label} 从不可空变为可空` }
        : { severity: 'breaking', area: '请求体', text: `${label} 从可空变为不可空` });
    } else {
      changes.push(!oNull && nNull
        ? { severity: 'breaking', area: '响应', text: `${label} 从不可空变为可空（客户端可能收到 null）` }
        : { severity: 'compatible', area: '响应', text: `${label} 从可空变为不可空` });
    }
  }

  // format
  if ((o.format || null) !== (n.format || null)) {
    changes.push({ severity: 'breaking', area: mode === 'request' ? '请求体' : '响应', text: `${label} format 变化：${o.format || '无'} → ${n.format || '无'}` });
  }

  // enum
  const oEnum = Array.isArray(o.enum) ? o.enum : null;
  const nEnum = Array.isArray(n.enum) ? n.enum : null;
  if (stable(oEnum) !== stable(nEnum)) {
    if (!oEnum && nEnum) {
      changes.push({ severity: mode === 'request' ? 'breaking' : 'compatible', area: mode === 'request' ? '请求体' : '响应', text: `${label} 新增枚举限制：${formatValue(nEnum)}` });
    } else if (oEnum && !nEnum) {
      changes.push({ severity: 'compatible', area: mode === 'request' ? '请求体' : '响应', text: `${label} 取消枚举限制` });
    } else {
      const oldSet = new Set(oEnum.map((v) => stable(v)));
      const newSet = new Set(nEnum.map((v) => stable(v)));
      const removed = oEnum.filter((v) => !newSet.has(stable(v)));
      const added = nEnum.filter((v) => !oldSet.has(stable(v)));
      if (removed.length) changes.push({ severity: 'breaking', area: mode === 'request' ? '请求体' : '响应', text: `${label} 移除枚举值 ${formatValue(removed)}` });
      if (added.length) {
        changes.push(mode === 'request'
          ? { severity: 'compatible', area: '请求体', text: `${label} 新增枚举值 ${formatValue(added)}` }
          : { severity: 'breaking', area: '响应', text: `${label} 新增枚举值 ${formatValue(added)}（客户端可能需要兼容新值）` });
      }
    }
  }

  // 约束（请求侧任何约束变化都可能拒绝原先合法请求；响应侧只视为文档信息）
  for (const key of CONSTRAINT_KEYS) {
    if (stable(o[key]) === stable(n[key])) continue;
    if (mode === 'request') {
      const relaxing = o[key] !== undefined && n[key] === undefined;
      changes.push({ severity: relaxing ? 'compatible' : 'breaking', area: '请求体', text: `${label} 约束 ${key} 变化：${formatValue(o[key])} → ${formatValue(n[key])}` });
    } else {
      changes.push({ severity: 'compatible', area: '响应', text: `${label} 约束 ${key} 变化：${formatValue(o[key])} → ${formatValue(n[key])}` });
    }
  }

  // 对象属性
  const oProps = o.properties && typeof o.properties === 'object' ? o.properties : {};
  const nProps = n.properties && typeof n.properties === 'object' ? n.properties : {};
  const oReq = new Set(Array.isArray(o.required) ? o.required : []);
  const nReq = new Set(Array.isArray(n.required) ? n.required : []);
  const mediaRoot = /^(请求体|响应)\([^)]*\)(\[\])?$/.test(where);
  const prefix = (isRoot && where.includes('(')) || mediaRoot ? '' : (where ? where + '.' : '');
  for (const k of Object.keys(oProps)) {
    const path = `${prefix}${k}`;
    if (!(k in nProps)) {
      changes.push({ severity: 'breaking', area: mode === 'request' ? '请求体' : '响应', text: `${fieldLabel(mode, path, false)} 被删除` });
      continue;
    }
    const wasReq = oReq.has(k);
    const isReq = nReq.has(k);
    if (!wasReq && isReq) {
      changes.push(mode === 'request'
        ? { severity: 'breaking', area: '请求体', text: `请求字段 ${path} 从可选变为必填` }
        : { severity: 'compatible', area: '响应', text: `响应字段 ${path} 从可选变为必填` });
    } else if (wasReq && !isReq) {
      changes.push(mode === 'request'
        ? { severity: 'compatible', area: '请求体', text: `请求字段 ${path} 从必填变为可选` }
        : { severity: 'breaking', area: '响应', text: `响应字段 ${path} 从必填变为可选（可能缺失）` });
    }
    diffSchema(oldSpec, newSpec, oProps[k], nProps[k], path, mode, changes, seen, depth + 1, false);
  }
  for (const k of Object.keys(nProps)) {
    if (k in oProps) continue;
    const path = `${prefix}${k}`;
    const isReq = nReq.has(k);
    if (mode === 'request') {
      changes.push(isReq
        ? { severity: 'breaking', area: '请求体', text: `请求新增必填字段 ${path}（${typeLabel(newSpec, nProps[k])}）` }
        : { severity: 'compatible', area: '请求体', text: `请求新增可选字段 ${path}（${typeLabel(newSpec, nProps[k])}）` });
    } else {
      changes.push({ severity: 'compatible', area: '响应', text: `响应新增字段 ${path}（${typeLabel(newSpec, nProps[k])}）` });
    }
  }

  // 数组元素
  if (oType === 'array' && nType === 'array') {
    diffSchema(oldSpec, newSpec, o.items, n.items, `${where}[]`, mode, changes, seen, depth + 1, false);
  }

  // 复杂复合结构（无法细分，保守当作 breaking）
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (stable(o[key]) !== stable(n[key])) {
      changes.push({ severity: 'breaking', area: mode === 'request' ? '请求体' : '响应', text: `${label} 的 ${key} 结构变化（无法细分）` });
    }
  }
}

function diffParameters(oldSpec, oldOp, newSpec, newOp) {
  const changes = [];
  const map = (op) => new Map((op.parameters || []).map((p) => [`${p.in}:${p.name}`, p]));
  const om = map(oldOp);
  const nm = map(newOp);
  for (const [k, o] of om) {
    const n = nm.get(k);
    if (!n) { changes.push({ severity: 'breaking', area: '参数', text: `删除${o.in}参数 ${o.name}` }); continue; }
    if (!!o.required !== !!n.required) {
      changes.push({ severity: n.required ? 'breaking' : 'compatible', area: '参数', text: `${n.in}参数 ${n.name} ${n.required ? '变为必填' : '变为可选'}` });
    }
    diffSchema(oldSpec, newSpec, o.schema, n.schema, `${n.in}参数 ${n.name}`, 'request', changes, new Set(), 0, true);
  }
  for (const [k, n] of nm) {
    if (om.has(k)) continue;
    changes.push({ severity: n.required ? 'breaking' : 'compatible', area: '参数', text: `新增${n.in}参数 ${n.name}（${n.required ? '必填' : '可选'}）` });
  }
  return changes;
}

function diffRequestBody(oldSpec, oldOp, newSpec, newOp) {
  const changes = [];
  const ob = oldOp.requestBody;
  const nb = newOp.requestBody;
  if (!ob && !nb) return changes;
  if (!ob && nb) {
    changes.push({ severity: nb.required ? 'breaking' : 'compatible', area: '请求体', text: `新增${nb.required ? '必填' : '可选'}请求体` });
    return changes;
  }
  if (ob && !nb) {
    changes.push({ severity: 'compatible', area: '请求体', text: '删除请求体' });
    return changes;
  }
  if (!!ob.required !== !!nb.required) {
    changes.push({
      severity: nb.required ? 'breaking' : 'compatible',
      area: '请求体',
      text: `请求体从${ob.required ? '必填' : '可选'}变为${nb.required ? '必填' : '可选'}`,
    });
  }
  const oldContent = ob.content || {};
  const newContent = nb.content || {};
  for (const ct of Object.keys(oldContent)) {
    if (!(ct in newContent)) changes.push({ severity: 'breaking', area: '请求体', text: `移除请求体 Content-Type ${ct}` });
  }
  for (const ct of Object.keys(newContent)) {
    if (!(ct in oldContent)) { changes.push({ severity: 'compatible', area: '请求体', text: `新增请求体 Content-Type ${ct}` }); continue; }
    diffSchema(oldSpec, newSpec, oldContent[ct]?.schema, newContent[ct]?.schema, `请求体(${ct})`, 'request', changes, new Set(), 0, true);
  }
  return changes;
}

function diffResponses(oldSpec, oldOp, newSpec, newOp) {
  const changes = [];
  const oldResp = oldOp.responses || {};
  const newResp = newOp.responses || {};
  for (const st of new Set([...Object.keys(oldResp), ...Object.keys(newResp)])) {
    const o = oldResp[st];
    const n = newResp[st];
    if (o && !n) { changes.push({ severity: 'breaking', area: '响应', text: `删除 HTTP ${st} 响应定义` }); continue; }
    if (!o && n) { changes.push({ severity: 'compatible', area: '响应', text: `新增 HTTP ${st} 响应定义` }); continue; }
    const oc = o.content || {};
    const nc = n.content || {};
    for (const ct of Object.keys(oc)) {
      if (!(ct in nc)) changes.push({ severity: 'breaking', area: '响应', text: `HTTP ${st} 移除响应 Content-Type ${ct}` });
    }
    for (const ct of Object.keys(nc)) {
      if (!(ct in oc)) { changes.push({ severity: 'compatible', area: '响应', text: `HTTP ${st} 新增响应 Content-Type ${ct}` }); continue; }
      diffSchema(oldSpec, newSpec, oc[ct]?.schema, nc[ct]?.schema, `响应(${st} ${ct})`, 'response', changes, new Set(), 0, true);
      if (stable(oc[ct]?.example) !== stable(nc[ct]?.example)) {
        changes.push({ severity: 'compatible', area: '响应', text: `HTTP ${st} ${ct} 响应示例更新` });
      }
    }
    if (o.description !== n.description) {
      changes.push({ severity: 'compatible', area: '响应', text: `HTTP ${st} 响应描述更新` });
    }
  }
  return changes;
}

export function diffOpenApi(oldSpec, newSpec) {
  const oldOps = listOperations(oldSpec);
  const newOps = listOperations(newSpec);
  const added = [];
  const removed = [];
  const modified = [];
  for (const [key, op] of newOps) if (!oldOps.has(key)) added.push({ key, summary: op.summary || '' });
  for (const [key, op] of oldOps) if (!newOps.has(key)) removed.push({ key, summary: op.summary || '' });
  for (const [key, oldOp] of oldOps) {
    const newOp = newOps.get(key);
    if (!newOp || stable(oldOp) === stable(newOp)) continue;
    const changes = [];
    if ((oldOp.summary || '') !== (newOp.summary || '')) {
      changes.push({ severity: 'compatible', area: '摘要', text: `摘要变化：「${oldOp.summary || ''}」→「${newOp.summary || ''}」` });
    }
    if ((oldOp.description || '') !== (newOp.description || '')) {
      changes.push({ severity: 'compatible', area: '描述', text: '接口描述更新' });
    }
    if (!!oldOp.deprecated !== !!newOp.deprecated) {
      changes.push({ severity: 'compatible', area: '描述', text: oldOp.deprecated ? '取消 deprecated 标记' : '标记为 deprecated' });
    }
    const oldHasSec = Array.isArray(oldOp.security) && oldOp.security.length > 0;
    const newHasSec = Array.isArray(newOp.security) && newOp.security.length > 0;
    if (stable(oldOp.security ?? null) !== stable(newOp.security ?? null)) {
      if (!oldHasSec && newHasSec) changes.push({ severity: 'breaking', area: '鉴权', text: '新增接口鉴权要求' });
      else if (oldHasSec && !newHasSec) changes.push({ severity: 'compatible', area: '鉴权', text: '取消接口鉴权要求' });
      else changes.push({ severity: 'breaking', area: '鉴权', text: '接口鉴权方案变化' });
    }
    changes.push(...diffParameters(oldSpec, oldOp, newSpec, newOp));
    changes.push(...diffRequestBody(oldSpec, oldOp, newSpec, newOp));
    changes.push(...diffResponses(oldSpec, oldOp, newSpec, newOp));
    if (!changes.length) changes.push({ severity: 'compatible', area: '其他', text: '请求示例/标签/operationId 等扩展信息更新' });
    modified.push({ key, summary: newOp.summary || oldOp.summary || '', breaking: changes.some((c) => c.severity === 'breaking'), changes });
  }
  added.sort((a, b) => a.key.localeCompare(b.key));
  removed.sort((a, b) => a.key.localeCompare(b.key));
  modified.sort((a, b) => a.key.localeCompare(b.key));
  const breakingCount = removed.length + modified.filter((m) => m.breaking).length;
  return {
    added,
    removed,
    modified,
    counts: {
      added: added.length,
      removed: removed.length,
      modified: modified.length,
      breaking: breakingCount,
      compatible: added.length + modified.filter((m) => !m.breaking).length,
    },
    hasChanges: added.length + removed.length + modified.length > 0,
    hasBreaking: breakingCount > 0,
    changedKeys: [...new Set([...added.map((x) => x.key), ...modified.map((x) => x.key), ...removed.map((x) => x.key)])],
  };
}

function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')).map((a) => a.slice(2)));
  const files = args.filter((a) => !a.startsWith('--'));
  if (files.length < 2) {
    console.error('用法: node openapi-diff.mjs <old.json> <new.json> [--json] [--fail-on-breaking]');
    process.exit(1);
  }
  const oldSpec = JSON.parse(fs.readFileSync(files[0], 'utf8'));
  const newSpec = JSON.parse(fs.readFileSync(files[1], 'utf8'));
  const diff = diffOpenApi(oldSpec, newSpec);
  if (flags.has('json')) console.log(JSON.stringify(diff, null, 2));
  else {
    console.log(`接口变化：新增 ${diff.counts.added} / 修改 ${diff.counts.modified} / 删除 ${diff.counts.removed}（破坏性 ${diff.counts.breaking}，兼容 ${diff.counts.compatible}）`);
    for (const a of diff.added) console.log(`  + ${a.key}  ${a.summary}  [兼容]`);
    for (const r of diff.removed) console.log(`  - ${r.key}  ${r.summary}  [破坏性]`);
    for (const m of diff.modified) {
      console.log(`  ~ ${m.key}  ${m.summary}  [${m.breaking ? '含破坏性变更' : '兼容'}]`);
      for (const c of m.changes) console.log(`      [${c.severity}] [${c.area}] ${c.text}`);
    }
    if (!diff.hasChanges) console.log('  未检测到接口定义变化');
  }
  if (flags.has('fail-on-breaking') && diff.hasBreaking) process.exit(2);
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
