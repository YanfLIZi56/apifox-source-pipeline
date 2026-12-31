/**
 * Apifox CLI 调用辅助（Windows 兼容）。
 * 同步与测试执行器共用。
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export function quoteCmdArg(value) {
  const v = String(value);
  if (v === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(v)) return v;
  return '"' + v.replace(/"/g, '""') + '"';
}

/**
 * 跨平台调用 Apifox CLI。
 * - APIFOX_CLI 指向 .js/.mjs/.cjs 时用当前 node 执行（离线测试/自定义包装）。
 * - Windows 上 apifox 是 npm 的 .cmd/.ps1 shim，spawnSync('apifox') 会 ENOENT；
 *   统一经 cmd.exe /d /s /c 并逐个参数加引号。
 */
export function makeSpawnCli(cliPath) {
  return function spawnCli(args) {
    const opts = { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 };
    if (/\.(mjs|cjs|js)$/i.test(cliPath) && fs.existsSync(cliPath)) {
      return spawnSync(process.execPath, [cliPath, ...args], opts);
    }
    if (process.platform === 'win32') {
      const line = [cliPath, ...args].map(quoteCmdArg).join(' ');
      return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true });
    }
    return spawnSync(cliPath, args, opts);
  };
}

export { parseLooseJson as parseLooseJsonOut } from './common.mjs';
