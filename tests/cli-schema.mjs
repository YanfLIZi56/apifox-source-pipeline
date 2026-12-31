#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { SKILL_ROOT, readJson, writeJson, parseLooseJson } from '../scripts/lib/common.mjs';
import { makeSpawnCli } from '../scripts/lib/cli.mjs';

const cli = makeSpawnCli(process.argv[2] || process.env.APIFOX_CLI || 'apifox');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apifox-cli-schema-'));
const ws = path.join(tmp, '.apifox-agent');
const state = path.join(tmp, 'mock.json');
const env = { ...process.env, APIFOX_CLI: path.join(SKILL_ROOT, 'tests/mock-apifox.mjs'), MOCK_APIFOX_STATE: state };
const run = (script, ...args) => execFileSync(process.execPath, [path.join(SKILL_ROOT, `scripts/${script}.mjs`), ws, ...args], { env });
try {
  fs.cpSync(path.join(SKILL_ROOT, 'tests/fixtures/sample/.apifox-agent'), ws, { recursive: true });
  const configFile = path.join(ws, 'config.json');
  const config = readJson(configFile);
  Object.assign(config.apifox, { environmentId: 1, baseUrl: 'http://localhost:8080' });
  writeJson(configFile, config);
  run('build-openapi');
  run('sync-apifox', '--yes');
  run('gen-case-payloads');
  run('gen-scenario-payloads');
  for (let pass = 0; pass < 2; pass++) run('apply-payloads', '--cases', '--scenarios', '--yes');
  const checked = new Set();
  for (const [command, action, schema, , file] of readJson(state).calls) {
    if (command !== 'cli-schema' || action !== 'validate') continue;
    const result = cli(['cli-schema', 'validate', schema, '--file', file]);
    const response = parseLooseJson(result.stdout);
    assert.ok(result.status === 0 && response?.success && response.data?.valid === true,
      `${schema} ${path.basename(file)}: ${(result.stdout || result.stderr || String(result.error)).slice(0, 900)}`);
    checked.add(schema);
  }
  for (const schema of ['test-case-create', 'test-case-update', 'test-scenario-create', 'test-scenario-update', 'environment-update', 'endpoint-update']) {
    assert.ok(checked.has(schema), `未验证 ${schema}`);
  }
  console.log(`本机 CLI 离线校验通过：${[...checked].join(', ')}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
