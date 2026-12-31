#!/usr/bin/env node
/**
 * 离线 selftest 用的假 Apifox CLI：
 * 模拟文档同步和用例、场景执行器，把云端状态写到 MOCK_APIFOX_STATE 指向的 JSON 文件。
 * 不会访问网络。
 */
import fs from 'node:fs';
import path from 'node:path';

const stateFile = process.env.MOCK_APIFOX_STATE;
if (!stateFile) {
  console.error('MOCK_APIFOX_STATE is not set');
  process.exit(1);
}

function load() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return { endpoints: {}, nextId: 1, calls: [], imports: [], environment: null, ...s };
  } catch {
    return { endpoints: {}, nextId: 1, calls: [], imports: [], environment: null };
  }
}
function save(st) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2) + '\n', 'utf8');
}

const args = process.argv.slice(2);
const st = load();
st.calls.push(args);

function opt(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}
function done(obj) {
  save(st);
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const cmd = args[0];
const sub = args[1];

if (process.env.MOCK_FAIL === args.slice(0, 2).join(' ') || process.env.MOCK_FAIL === cmd) {
  done({ success: false, error: { code: 'API_ERROR', message: 'simulated offline' } });
  process.exitCode = 1;
} else if (cmd === '--version') {
  process.stdout.write('mock-apifox 0.0.0\n');
} else if (cmd === 'branch' && sub === 'list') {
  done({ success: true, data: [{ name: 'ai/20261231-from-main-roundtrip', projectId: 9194083, isAiWritableBranch: true, isMain: false }] });
} else if (cmd === 'import') {
  const file = opt('--file');
  const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = [];
  const methods = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];
  for (const [p, item] of Object.entries(spec.paths || {})) {
    for (const m of methods) {
      if (!item || !item[m]) continue;
      const key = `${m.toUpperCase()} ${p}`;
      keys.push(key);
      if (!st.endpoints[key]) {
        st.endpoints[key] = { id: st.nextId++, method: m.toUpperCase(), path: p, doc: JSON.parse(JSON.stringify(item[m])), serverId: '' };
      } else {
        // overwrite 模式：以导入内容覆盖（保留 id/serverId）
        st.endpoints[key].doc = JSON.parse(JSON.stringify(item[m]));
      }
    }
  }
  st.imports.push({ file: path.basename(file), keys });
  done({ success: true, data: { imported: keys.length }, agentHints: { summary: `mock imported ${keys.length}` } });
} else if (cmd === 'endpoint' && sub === 'list') {
  const items = Object.values(st.endpoints);
  if (process.env.MOCK_LIST === 'duplicate') items.push({ ...items[0], id: 9999 });
  done({ success: true, data: process.env.MOCK_LIST === 'partial' ? { items, hasMore: true } : items });
} else if (cmd === 'endpoint' && sub === 'delete') {
  const id = args[2];
  const entry = Object.entries(st.endpoints).find(([, ep]) => String(ep.id) === id);
  if (!entry) {
    done({ success: false, error: { message: `mock endpoint not found: ${id}` } });
  } else {
    delete st.endpoints[entry[0]];
    done({ success: true, data: { id } });
  }
} else if (cmd === 'endpoint' && sub === 'get') {
  const id = args[2];
  const ep = Object.values(st.endpoints).find((e) => String(e.id) === id);
  if (!ep) done({ success: false, error: { message: `mock endpoint not found: ${id}` } });
  else done({ success: true, data: { id: ep.id, method: ep.method, path: ep.path, serverId: ep.serverId || '', doc: ep.doc } });
} else if (cmd === 'endpoint' && sub === 'update') {
  const id = args[2];
  const ep = Object.values(st.endpoints).find((e) => String(e.id) === id);
  if (!ep) {
    done({ success: false, error: { message: `mock endpoint not found: ${id}` } });
  } else {
    try {
      const payload = JSON.parse(fs.readFileSync(opt('--file'), 'utf8'));
      if (payload.serverId !== undefined) ep.serverId = payload.serverId;
      // 人工编辑模拟：description/summary 补丁直接改进 doc（对 drift 检测而言与网页端手改等价）
      if (payload.description !== undefined) ep.doc.description = payload.description;
      if (payload.summary !== undefined) ep.doc.summary = payload.summary;
      done({ success: true, data: { id } });
    } catch {
      done({ success: false, error: { message: 'mock endpoint update payload invalid' } });
    }
  }
} else if (cmd === 'project' && sub === 'get') {
  done({ success: true, data: { id: args[2] || '12345', name: 'Mock Project' } });
} else if (cmd === 'export') {
  // 模拟云端导出：把存储的 endpoint doc 渲染成 OpenAPI（真实 Apifox 的形态改写由 tests/roundtrip.mjs 在实验项目验证）
  const outFile = opt('--output');
  if (!outFile) { done({ success: false, error: { message: 'mock export needs --output' } }); }
  else {
    const paths = {};
    for (const ep of Object.values(st.endpoints)) {
      paths[ep.path] = paths[ep.path] || {};
      paths[ep.path][ep.method.toLowerCase()] = ep.doc;
    }
    const spec = { openapi: '3.0.1', info: { title: 'Mock Project', version: '1.0.0' }, paths, components: { schemas: {}, responses: {}, securitySchemes: {} }, servers: [] };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    if (process.env.MOCK_ROUNDTRIP_DIFF && st.calls.filter(call => call[0] === 'export').length === 2) {
      spec.paths['/auth/register'].post.summary = 'sensitive-fixture-value';
    }
    fs.writeFileSync(outFile, JSON.stringify(spec, null, 2) + '\n', 'utf-8');
    done({ success: true, data: { exported: Object.keys(st.endpoints).length } });
  }
} else if (cmd === 'project' && sub === 'settings' && args[2] === 'get') {
  done({
    success: true,
    data: {
      servers: [
        { id: 'default', name: '默认服务' },
        { id: 777, moduleId: 777, name: '默认服务' },
      ],
    },
  });
} else if (cmd === 'environment' && sub === 'update') {
  const envId = args[2];
  const file = opt('--file');
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.environment = { envId: String(envId), file: path.basename(file), payload };
  done({ success: true, data: { id: envId } });
} else if (cmd === 'cli-schema' && sub === 'validate') {
  const file = opt('--file');
  const kind = args[2];
  let valid = false;
  try {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (kind === 'environment-update') {
      valid = typeof payload.baseUrl === 'string' && payload.baseUrls && typeof payload.baseUrls === 'object';
    } else if (kind === 'test-scenario-create') {
      valid = typeof payload.name === 'string' && typeof payload.description === 'string'
        && Number.isInteger(payload.folderId) && Number.isInteger(payload.priority);
    } else {
      // test-case-create / test-case-update / test-scenario-create / test-scenario-update / endpoint-update / server-bind：
      // mock 只做行为模拟，结构准确性由真实 cli-schema 保证
      valid = payload && typeof payload === 'object' && !Array.isArray(payload);
    }
  } catch { valid = false; }
  done({ success: true, valid, data: { valid } });
} else if (cmd === 'cli-schema' && sub === 'get') {
  done({ success: true, data: { type: 'object' } });
} else if (cmd === 'test-case' && sub === 'create') {
  const file = opt('--file');
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  const id = `tc-${st.nextCaseId || (st.nextCaseId = 1)}`;
  st.nextCaseId += 1;
  st.testCases = st.testCases || {};
  st.testCases[id] = { id, name: payload.name, endpointId: payload.apiDetailId, payload };
  done({ success: true, data: { id } });
} else if (cmd === 'test-case' && sub === 'get') {
  const id = args[2];
  const tc = (st.testCases || {})[id];
  if (!tc) done({ success: false, error: { code: 'NOT_FOUND', message: `mock test-case not found: ${id}` } });
  else done({ success: true, data: tc });
} else if (cmd === 'test-case' && sub === 'update') {
  const id = args[2];
  const tc = (st.testCases || {})[id];
  if (!tc) done({ success: false, error: { message: `mock test-case not found: ${id}` } });
  else {
    const payload = JSON.parse(fs.readFileSync(opt('--file'), 'utf8'));
    tc.payload = payload;
    tc.name = payload.name || tc.name;
    done({ success: true, data: { id } });
  }
} else if (cmd === 'test-case' && sub === 'list') {
  const endpointId = opt('--endpoint');
  let list = Object.values(st.testCases || {});
  if (endpointId) list = list.filter((t) => String(t.endpointId) === String(endpointId));
  done({ success: true, data: list });
} else if (cmd === 'test-scenario' && sub === 'create') {
  const { name } = JSON.parse(fs.readFileSync(opt('--file'), 'utf8'));
  const id = `sc-${st.nextScenarioId || (st.nextScenarioId = 1)}`;
  st.nextScenarioId += 1;
  st.testScenarios = st.testScenarios || {};
  st.testScenarios[id] = { id, name, steps: 0 };
  done({ success: true, data: { id, name } });
} else if (cmd === 'test-scenario' && sub === 'get') {
  const id = args[2];
  const sc = (st.testScenarios || {})[id];
  if (!sc) done({ success: false, error: { code: 'NOT_FOUND', message: `mock test-scenario not found: ${id}` } });
  else done({ success: true, data: sc });
} else if (cmd === 'test-scenario' && sub === 'update') {
  const id = args[2];
  const sc = (st.testScenarios || {})[id];
  if (!sc) done({ success: false, error: { message: `mock test-scenario not found: ${id}` } });
  else {
    const payload = JSON.parse(fs.readFileSync(opt('--file'), 'utf8'));
    sc.name = payload.name || sc.name;
    sc.steps = (payload.steps || []).length;
    sc.payload = payload;
    done({ success: true, data: { id } });
  }
} else if (cmd === 'test-scenario' && sub === 'list') {
  done({ success: true, data: Object.values(st.testScenarios || {}) });
} else {
  done({ success: false, error: { message: `mock unsupported command: ${args.join(' ')}` } });
}
