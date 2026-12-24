#!/usr/bin/env node
/**
 * 静态校验前端 IPC 命令 / 事件契约与 Rust 后端完全一致：
 *   1. `src/lib/ipc/*.ts` 及前端引导处的 `call` / `callRaw` / `invoke` 命令（含嵌套泛型）
 *      全部已在 `src-tauri/src/lib.rs` 的 `tauri::generate_handler![...]` 中注册；
 *   2. 禁止在允许清单外直接调用裸 `@tauri-apps/api/core::invoke`（含别名导入与动态 import）
 *      或直接从 `src/lib/ipc/transport` 绕过封装调用 `call`/`callRaw`；
 *   3. `src-tauri/src/events.rs` 中声明的每一个事件常量均已在 `src/lib/events.ts` 的顶层 `EventMap` 中映射。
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

/** 剥离行注释与块注释，同时保留字符串字面量（防止 URL 中的 // 误删） */
function stripComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 支持任意层嵌套泛型（如 `call<Record<string, Array<Foo>>>('cmd')`）的命令名提取器 */
function extractCommandCalls(code, fnNames) {
  const cmds = [];
  const fnRe = new RegExp(`(?<![.\\w$])(?:${fnNames.join('|')})\\b`, 'g');
  for (const m of code.matchAll(fnRe)) {
    let i = m.index + m[0].length;
    while (i < code.length && /\s/.test(code[i])) i += 1;
    // 跳过可能存在的嵌套泛型 `<...>`（注意 `=>` 箭头中的 `>` 不应提前闭合）
    if (code[i] === '<') {
      let depth = 0;
      while (i < code.length) {
        const ch = code[i];
        if (ch === '<') depth += 1;
        else if (ch === '>' && code[i - 1] !== '=') {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
        i += 1;
      }
      while (i < code.length && /\s/.test(code[i])) i += 1;
    }
    if (code[i] !== '(') continue;
    i += 1;
    while (i < code.length && /\s/.test(code[i])) i += 1;
    const q = code[i];
    if (q !== "'" && q !== '"') continue;
    const endQ = code.indexOf(q, i + 1);
    if (endQ === -1) continue;
    const name = code.slice(i + 1, endQ);
    if (/^[a-z][a-z0-9_]*$/.test(name)) {
      cmds.push(name);
    }
  }
  return cmds;
}

function parseRegisteredCommands() {
  const libText = stripComments(readFileSync(join(repoRoot, 'src-tauri/src/lib.rs'), 'utf8'));
  const start = libText.indexOf('tauri::generate_handler![');
  if (start === -1) throw new Error('未在 src-tauri/src/lib.rs 找到 tauri::generate_handler![');
  const openBracket = libText.indexOf('[', start);
  let depth = 0;
  let end = -1;
  for (let i = openBracket; i < libText.length; i += 1) {
    if (libText[i] === '[') depth += 1;
    else if (libText[i] === ']') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) throw new Error('未找到 generate_handler![...] 的匹配闭合 ]');

  const block = libText.slice(openBracket + 1, end);
  const commands = new Set();
  for (const rawItem of block.split(',')) {
    const cleaned = rawItem.replace(/#\[[^\]]*\]/g, '').trim();
    if (!cleaned) continue;
    const parts = cleaned.split('::');
    const name = parts[parts.length - 1]?.trim();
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
  const feCommands = new Map(); // cmd -> first relPath
  const escapes = [];

  for (const full of files) {
    const rel = full.slice(repoRoot.length + 1).replace(/\\/g, '/');
    const code = stripComments(readFileSync(full, 'utf8'));

    if (rel.startsWith('src/lib/ipc/')) {
      for (const cmd of extractCommandCalls(code, ['call', 'callRaw'])) {
        if (!feCommands.has(cmd)) feCommands.set(cmd, rel);
      }
    } else if (/from\s+['"](?:@\/lib\/ipc\/transport|\.\.?\/ipc\/transport)['"]/.test(code)) {
      if (/\b(?:call|callRaw)\b/.test(code)) {
        escapes.push(`禁止绕过 src/lib/ipc/ 直接调用 transport.call/callRaw (${rel})`);
      }
    }

    // 检查静态导入 `@tauri-apps/api/core` 中的 `invoke`（含别名 `invoke as foo`）
    const invokeAliases = [];
    for (const m of code.matchAll(
      /import\s*\{([^}]*)\}\s*from\s*['"]@tauri-apps\/api\/core['"]/g,
    )) {
      for (const spec of m[1].split(',')) {
        const trimmed = spec.replace(/^type\s+/, '').trim();
        const am = trimmed.match(/^invoke(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (am) invokeAliases.push(am[1] || 'invoke');
      }
    }
    const hasDynamicCoreImport = /import\s*\(\s*['"]@tauri-apps\/api\/core['"]\s*\)/.test(code);

    if ((invokeAliases.length > 0 || hasDynamicCoreImport) && !INVOKE_ESCAPE_ALLOWLIST.has(rel)) {
      escapes.push(`禁止绕过 src/lib/ipc/ 直接导入/调用 invoke() (${rel})`);
    }
    if (invokeAliases.length > 0) {
      for (const cmd of extractCommandCalls(code, invokeAliases)) {
        if (!feCommands.has(cmd)) feCommands.set(cmd, rel);
      }
    }
  }

  return { feCommands, escapes };
}

function parseEventsContract() {
  const rsText = stripComments(readFileSync(join(repoRoot, 'src-tauri/src/events.rs'), 'utf8'));
  const beEvents = new Set();
  for (const m of rsText.matchAll(/pub\s+const\s+[A-Z0-9_]+\s*:\s*&str\s*=\s*"([^"]+)"\s*;/g)) {
    beEvents.add(m[1]);
  }

  const tsText = stripComments(readFileSync(join(repoRoot, 'src/lib/events.ts'), 'utf8'));
  const mapStart = tsText.indexOf('export interface EventMap');
  if (mapStart === -1) throw new Error('未在 src/lib/events.ts 找到 export interface EventMap');
  const openBrace = tsText.indexOf('{', mapStart);
  if (openBrace === -1) throw new Error('未在 EventMap 找到 {');

  // 仅在顶层深度 (depth === 1) 解析事件名，绝不误捕获嵌套 payload 对象字段
  const feEvents = new Set();
  let depth = 0;
  let lineStart = openBrace;
  let closed = false;
  for (let i = openBrace; i < tsText.length; i += 1) {
    const ch = tsText[i];
    if (ch === '{') {
      depth += 1;
      if (depth === 1) lineStart = i + 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        closed = true;
        break;
      }
    } else if (ch === '\n' && depth === 1) {
      const line = tsText.slice(lineStart, i).trim();
      const km = line.match(/^(?:['"]([^'"]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))\s*:/);
      if (km) feEvents.add(km[1] || km[2]);
      lineStart = i + 1;
    }
  }
  if (!closed) throw new Error('未找到 EventMap 匹配闭合 }');
  return { beEvents, feEvents };
}

const beCommands = parseRegisteredCommands();
const { feCommands, escapes } = parseFrontendCommands();
const { beEvents, feEvents } = parseEventsContract();

const errors = [];

for (const [cmd, rel] of feCommands) {
  if (!beCommands.has(cmd)) {
    errors.push(`前端调用了未注册的 Rust 命令 '${cmd}' (${rel})`);
  }
}

for (const msg of escapes) errors.push(msg);

for (const ev of beEvents) {
  if (!feEvents.has(ev)) {
    errors.push(
      `后端事件 '${ev}' (src-tauri/src/events.rs) 未在 src/lib/events.ts 的 EventMap 中声明`,
    );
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
