#!/usr/bin/env node
/**
 * 静态校验前端 IPC 命令 / 事件契约与 Rust 后端完全一致：
 *   1. `src/lib/ipc/*.ts` 及前端引导处的 `call` / `callRaw` / `invoke` 命令全部已在
 *      `src-tauri/src/lib.rs` 的 `tauri::generate_handler![...]` 中注册；
 *   2. 禁止在允许清单外直接调用裸 `@tauri-apps/api/core::invoke`（必须经 `src/lib/ipc/`）；
 *   3. `src-tauri/src/events.rs` 中声明的每一个事件常量均已在 `src/lib/events.ts` 的 `EventMap` 中映射。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const INVOKE_ESCAPE_ALLOWLIST = new Set([
  'src/lib/ipc/transport.ts',
  'src/main.tsx',
  'src/i18n/index.ts',
]);

function walkFiles(dir, exts, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, exts, out);
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function parseRegisteredCommands() {
  const libText = readFileSync(join(repoRoot, 'src-tauri/src/lib.rs'), 'utf8');
  const start = libText.indexOf('tauri::generate_handler![');
  if (start === -1) throw new Error('未在 src-tauri/src/lib.rs 找到 tauri::generate_handler![');
  const end = libText.indexOf('])', start);
  if (end === -1) throw new Error('未找到 generate_handler! 结束符 ])');
  const block = libText.slice(start, end);
  const commands = new Set();
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line || line.startsWith('#[') || line.startsWith('tauri::generate_handler!')) continue;
    const cleaned = line.replace(/,$/, '').trim();
    const parts = cleaned.split('::');
    const name = parts[parts.length - 1];
    if (name && /^[a-z][a-z0-9_]*$/.test(name)) {
      commands.add(name);
    }
  }
  return commands;
}

function parseFrontendCommands() {
  const srcRoot = join(repoRoot, 'src');
  const files = walkFiles(srcRoot, ['.ts', '.tsx']).filter(
    (f) => !f.endsWith('.test.ts') && !f.endsWith('.test.tsx'),
  );
  const feCommands = new Map(); // cmd -> first relPath:line
  const invokeEscapes = [];

  const callRe = /\b(?:call|callRaw)\s*(?:<[^>]*>)?\s*\(\s*['"]([a-z][a-z0-9_]*)['"]/g;
  const invokeImportRe = /from\s+['"]@tauri-apps\/api\/core['"]/;
  const invokeCallRe = /\binvoke\s*(?:<[^>]*>)?\s*\(\s*['"]([a-z][a-z0-9_]*)['"]/g;

  for (const full of files) {
    const rel = full.slice(repoRoot.length + 1).replace(/\\/g, '/');
    const text = readFileSync(full, 'utf8');

    if (rel.startsWith('src/lib/ipc/')) {
      for (const m of text.matchAll(callRe)) {
        if (!feCommands.has(m[1])) feCommands.set(m[1], rel);
      }
    }

    if (invokeImportRe.test(text)) {
      const hasInvoke = /\binvoke\s*(?:<|\()/.test(text);
      if (hasInvoke && !INVOKE_ESCAPE_ALLOWLIST.has(rel)) {
        invokeEscapes.push(rel);
      }
      for (const m of text.matchAll(invokeCallRe)) {
        if (!feCommands.has(m[1])) feCommands.set(m[1], rel);
      }
    }
  }

  return { feCommands, invokeEscapes };
}

function parseEventsContract() {
  const rsText = readFileSync(join(repoRoot, 'src-tauri/src/events.rs'), 'utf8');
  const beEvents = new Set();
  for (const m of rsText.matchAll(/pub\s+const\s+[A-Z0-9_]+\s*:\s*&str\s*=\s*"([^"]+)"\s*;/g)) {
    beEvents.add(m[1]);
  }

  const tsText = readFileSync(join(repoRoot, 'src/lib/events.ts'), 'utf8');
  const mapStart = tsText.indexOf('export interface EventMap {');
  if (mapStart === -1) throw new Error('未在 src/lib/events.ts 找到 export interface EventMap {');
  const mapEnd = tsText.indexOf('\n}', mapStart);
  const mapBlock = tsText.slice(mapStart, mapEnd);
  const feEvents = new Set();
  for (const m of mapBlock.matchAll(/^\s*(?:['"]([a-z0-9-]+)['"]|([a-z][a-z0-9_]*))\s*:/gm)) {
    feEvents.add(m[1] || m[2]);
  }
  return { beEvents, feEvents };
}

const beCommands = parseRegisteredCommands();
const { feCommands, invokeEscapes } = parseFrontendCommands();
const { beEvents, feEvents } = parseEventsContract();

const errors = [];

for (const [cmd, rel] of feCommands) {
  if (!beCommands.has(cmd)) {
    errors.push(`前端调用了未注册的 Rust 命令 '${cmd}' (${rel})`);
  }
}

for (const rel of invokeEscapes) {
  errors.push(`禁止绕过 src/lib/ipc/ 直接调用 invoke() (${rel})`);
}

for (const ev of beEvents) {
  if (!feEvents.has(ev)) {
    errors.push(`后端事件 '${ev}' (src-tauri/src/events.rs) 未在 src/lib/events.ts 的 EventMap 中声明`);
  }
}

if (errors.length > 0) {
  console.error('IPC / 事件契约校验失败：');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `IPC 契约 OK：前端 ${feCommands.size} 个命令 / 后端 ${beCommands.size} 个注册命令，${beEvents.size} 个事件 100% 对齐`,
);
