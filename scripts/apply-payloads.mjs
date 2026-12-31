#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, readJson, writeJson } from './lib/common.mjs';
import { makeSpawnCli, parseLooseJsonOut } from './lib/cli.mjs';
import { readBatch } from './lib/render-batch.mjs';

const { workspace, flags, opts } = parseArgs(process.argv.slice(2));
const spawnCli = makeSpawnCli(process.env.APIFOX_CLI || 'apifox');
const schemas = new Set();
const config = readJson(path.join(workspace, 'config.json')).apifox;
const projectId = String(config.projectId || '');
const branch = config.branch || null;
const target = ['--project', projectId, ...(branch ? ['--branch', branch] : [])];
const matches = entry => String(entry?.projectId) === projectId && (entry.branch || null) === branch;

function call(args, allowMissing = false) {
  const result = spawnCli(args[0] === 'cli-schema' ? args : [...args, ...target]);
  const json = parseLooseJsonOut(result.stdout);
  if (allowMissing && json?.success === false && json.error?.code === 'NOT_FOUND') return null;
  if (result.status !== 0 || json?.success !== true || (allowMissing && !json.data?.id)) {
    throw new Error(`${args.slice(0, 2).join(' ')} 失败：${json?.error?.code || result.error?.code || '返回异常'}，请核对远端后重试`);
  }
  return json.data;
}

function validate(schema, file) {
  if (!schemas.has(schema)) {
    if (!call(['cli-schema', 'get', schema])) throw new Error(`无法获取 ${schema}`);
    schemas.add(schema);
  }
  if (call(['cli-schema', 'validate', schema, '--file', file])?.valid !== true) {
    throw new Error(`${schema} 校验失败：${path.basename(file)}`);
  }
}

function adopt(kind, payload) {
  const filter = kind === 'test-case' ? ['--endpoint', String(payload.apiDetailId)] : [];
  const data = call([kind, 'list', ...filter]);
  const list = Array.isArray(data) ? data : data?.list ?? data?.[kind === 'test-case' ? 'testCases' : 'testScenarios'];
  if (!Array.isArray(list) || data.hasMore || data.total > list.length || list.some(item => !item?.id || !item.name)) {
    throw new Error(`${kind} 列表不完整，不能收养`);
  }
  const candidates = list.filter(item => item.name === payload.name);
  if (candidates.length !== 1) throw new Error(`同名匹配 ${candidates.length} 条，不能唯一收养 ${payload.name}`);
  const id = candidates[0].id;
  if (opts['confirm-adopt'] !== String(id)) throw new Error(`请单独确认收养 ${payload.name}：--confirm-adopt=${id}`);
  return id;
}

function prepare(option, kind, folder, defaultDir) {
  const file = path.join(workspace, folder, 'applied.json');
  const registry = fs.existsSync(file) ? readJson(file) : {};
  const ids = new Set();
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) throw new Error(`登记表异常：${file}`);
  for (const entry of Object.values(registry)) {
    if (!matches(entry) || !entry.apifoxId || ids.has(String(entry.apifoxId))) throw new Error(`登记表目标不符或 ID 异常：${file}`);
    ids.add(String(entry.apifoxId));
  }
  const jobs = readBatch(workspace, path.resolve(workspace, opts[option] || `tmp/${defaultDir}`), kind);
  for (const job of jobs) {
    const { id, payload } = job;
    if (!payload.name) throw new Error(`${id} 缺少 name`);
    const entry = Object.hasOwn(registry, id) && registry[id];
    if (entry) {
      const remote = call([kind, 'get', String(entry.apifoxId)], true);
      if (remote === null) job.recreate = true;
      else {
        const endpoint = remote?.apiDetailId ?? remote?.endpointId;
        if (String(remote?.id) !== String(entry.apifoxId) || (endpoint && String(endpoint) !== String(payload.apiDetailId))) {
          throw new Error(`${id} 远端 ID 或所属接口不符`);
        }
        job.remoteId = entry.apifoxId;
      }
    } else if (flags.has('adopt')) {
      job.remoteId = adopt(kind, payload);
      if (ids.has(String(job.remoteId))) throw new Error(`ID ${job.remoteId} 已登记`);
      ids.add(String(job.remoteId));
      job.adopted = true;
    }
    if (kind === 'test-scenario' && !job.remoteId) {
      job.metadata = job.file + '.metadata';
      writeJson(job.metadata, { name: payload.name, description: payload.description ?? '', folderId: 0, priority: payload.priority ?? 3 });
      validate('test-scenario-create', job.metadata);
    }
    validate(`${kind}-${kind === 'test-scenario' || job.remoteId ? 'update' : 'create'}`, job.file);
  }
  return { kind, jobs, registry, file };
}

function apply({ kind, jobs, registry, file }) {
  let created = 0, adopted = 0, recreated = 0;
  for (const job of jobs) {
    const { id, payload } = job;
    let apifoxId = job.remoteId;
    if (!apifoxId) {
      apifoxId = call([kind, 'create', '--file', job.metadata || job.file])?.id;
      if (!apifoxId) throw new Error(`${id} 创建未返回 ID，核对后用 --adopt 恢复`);
      created++;
    }
    const register = () => {
      const value = { projectId, branch, apifoxId, name: payload.name, at: new Date().toISOString() };
      Object.defineProperty(registry, id, { value, configurable: true, enumerable: true });
      writeJson(file, registry);
    };
    if (!job.remoteId || job.adopted) register();
    if (job.recreate && ++recreated <= 5) console.log(`${id} 远端已删除，重新创建 → ${apifoxId}`);
    if (job.adopted) adopted++;
    if (job.remoteId || job.metadata) {
      call([kind, 'update', String(apifoxId), '--file', job.file]);
      if (job.remoteId && !job.adopted) register();
    }
  }
  console.log(`[${kind}] create ${created} / update ${jobs.length - created} / 重建 ${recreated} / 收养 ${adopted}`);
}

try {
  if (!projectId || !matches(readJson(path.join(workspace, 'sync/sync-state.json')))) throw new Error('同步目标不一致，请核对项目和分支');
  const batches = [
    ['cases', 'test-case', 'tests', 'test-case-create'],
    ['scenarios', 'test-scenario', 'scenarios', 'test-scenario-update'],
  ].filter(([option]) => flags.has(option) || opts[option]);
  if (!batches.length) throw new Error('指定 --cases 或 --scenarios，可跟渲染目录或单个文件');
  if (opts['confirm-adopt'] && !flags.has('adopt')) throw new Error('收养必须指定 --adopt');
  console.log(`目标 ${projectId} / ${branch || 'main'}`);
  const prepared = batches.map(args => prepare(...args));
  if (!flags.has('yes')) {
    for (const { kind, jobs } of prepared) {
      const creates = jobs.filter(job => !job.remoteId).length;
      console.log(`[${kind}] 预检 create ${creates} / update ${jobs.length - creates} / 其中重建 ${jobs.filter(job => job.recreate).length} / 收养 ${jobs.filter(job => job.adopted).length}`);
    }
    console.log('预检通过，未写入；用户确认后加 --yes 写入');
    process.exit(0);
  }
  for (const batch of prepared) apply(batch);
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exitCode = 1;
}
