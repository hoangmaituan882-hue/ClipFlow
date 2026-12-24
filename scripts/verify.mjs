#!/usr/bin/env node
// 四层验证统一入口（L0 静态检查 / L1 局部快测 / L2 全量门禁 / L3 真实环境验收）
//
// 用法：
//   node scripts/verify.mjs l0                 # < 5s 静态门禁（跨平台边界、文件规模、三语 i18n、改动文件 eslint）
//   node scripts/verify.mjs l1                 # < 1m 按本次 git 改动自动跑增量 tsc + 关联 vitest + cargo check & 定向单测
//   node scripts/verify.mjs l2                 # 合并前全量门禁（全量 eslint/i18n/tsc/vitest/vite build/cargo test）
//   node scripts/verify.mjs l3 --suite bench   # 60s 真磁盘压力基准
//   node scripts/verify.mjs l3 --suite hw      # 本机硬件/OCR 冒烟
//   node scripts/verify.mjs l3 --suite live    # 联网翻译/邮箱联机测试

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tauriDir = join(repoRoot, 'src-tauri');
const cacheDir = join(repoRoot, 'node_modules', '.cache');
const eslintCache = 'node_modules/.cache/eslint.cache';
const isWin = process.platform === 'win32';

const args = process.argv.slice(2);
const level = (args[0] || 'l0').toLowerCase();
const suiteIdx = args.indexOf('--suite');
const suite = suiteIdx >= 0 ? (args[suiteIdx + 1] || 'bench').toLowerCase() : 'bench';
const forceFe = args.includes('--fe');
const forceBe = args.includes('--be');
const skipRustTest = args.includes('--check-only');

mkdirSync(cacheDir, { recursive: true });

const results = [];
let failed = false;

function fmtSec(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

function runStep(name, fn) {
  const t0 = performance.now();
  process.stdout.write(`\n[verify:${level.toUpperCase()}] ▶ ${name}\n`);
  const ok = fn();
  const elapsed = performance.now() - t0;
  results.push({ name, ok, elapsed });
  if (!ok) {
    failed = true;
    process.stdout.write(`[verify:${level.toUpperCase()}] ✖ ${name} (${fmtSec(elapsed)})\n`);
  } else {
    process.stdout.write(`[verify:${level.toUpperCase()}] ✔ ${name} (${fmtSec(elapsed)})\n`);
  }
  return ok;
}

function execBin(cmd, cmdArgs, cwd = repoRoot) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    shell: isWin && (cmd === 'pnpm' || cmd === 'corepack'),
  });
  return res.status === 0;
}

function execCapture(cmd, cmdArgs, cwd = repoRoot) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    encoding: 'utf8',
    shell: false,
  });
  return { ok: res.status === 0, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function getChangedFiles({ includeBranchDiff = false } = {}) {
  const tracked = execCapture('git', ['diff', '--name-only', 'HEAD'], repoRoot);
  const stagedAdded = execCapture(
    'git',
    ['diff', '--cached', '--diff-filter=A', '--name-only'],
    repoRoot,
  );
  const untracked = execCapture('git', ['ls-files', '--others', '--exclude-standard'], repoRoot);
  const all = new Set();
  const added = new Set();

  const collect = (stdout, targetSet) => {
    for (const line of stdout.split(/\r?\n/)) {
      const p = line.trim().replace(/\\/g, '/');
      if (p && existsSync(join(repoRoot, p))) {
        all.add(p);
        if (targetSet) targetSet.add(p);
      }
    }
  };

  collect(tracked.stdout, null);
  collect(stagedAdded.stdout, added);
  collect(untracked.stdout, added);

  // L2 或工作区干净的分支上，回退检查相对 main 的分支增量，避免 git commit 后绕过文件规模门禁
  if (includeBranchDiff || all.size === 0) {
    const branch = execCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
    if (branch.ok && branch.stdout.trim() && branch.stdout.trim() !== 'main') {
      const branchChanged = execCapture('git', ['diff', '--name-only', 'main...HEAD'], repoRoot);
      const branchAdded = execCapture(
        'git',
        ['diff', '--diff-filter=A', '--name-only', 'main...HEAD'],
        repoRoot,
      );
      if (branchChanged.ok) collect(branchChanged.stdout, null);
      if (branchAdded.ok) collect(branchAdded.stdout, added);
    }
  }

  return { all: [...all], added };
}

// 仅允许极少数进程入口/错误转换与待迁出的历史硬件后端文件豁免（绝不新增，持续清零）
const LEGACY_PLATFORM_ALLOWLIST = new Set([
  // 进程入口（mimalloc 分配器）与错误类型转换
  'src-tauri/src/main.rs',
  'src-tauri/src/error.rs',
  // 待迁入 platform/ 的 Tauri 壳层与硬件后端历史存量
  'src-tauri/src/tray.rs',
  'src-tauri/src/update.rs',
  'src-tauri/src/webview_env.rs',
  'src-tauri/src/wm.rs',
  'src-tauri/src/island/controls.rs',
  'src-tauri/src/island/live.rs',
  'src-tauri/src/island/mixer.rs',
  'src-tauri/src/island/osd_suppress.rs',
  'src-tauri/src/screen_record/pulse_sensors.rs',
]);

// 历史 macOS 条件编译存量白名单（绝不新增，逐步收归 platform/macos/）
const LEGACY_MACOS_ALLOWLIST = new Set([
  'src-tauri/src/clipboard/panel.rs',
  'src-tauri/src/commands/clipboard.rs',
  'src-tauri/src/events.rs',
  'src-tauri/src/imaging.rs',
  'src-tauri/src/lib.rs',
  'src-tauri/src/longshot/mod.rs',
  'src-tauri/src/ocr/latex.rs',
  'src-tauri/src/update.rs',
  'src-tauri/src/watchdog.rs',
  'src-tauri/src/web_watch.rs',
]);

function walkRustFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkRustFiles(full, out);
    else if (entry.name.endsWith('.rs')) out.push(full);
  }
  return out;
}

function stripRustComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '"' && src[i - 1] !== "'") {
      out += ch;
      i += 1;
      while (i < src.length) {
        out += src[i];
        if (src[i] === '\\' && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (src[i - 1] === '"') break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < src.length && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          if (src[i] === '\n') out += '\n';
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function checkPlatformBoundary() {
  const rsRoot = join(tauriDir, 'src');
  const winViolations = [];
  const macViolations = [];
  const winAllowlistHits = new Set();
  const macAllowlistHits = new Set();
  const winCrateRe = /\b(?:use\s+)?(?:windows(?:_core|_sys|_numerics|_collections)?|webview2_com)::/;
  const macCrateRe =
    /\b(?:use\s+)?(?:objc2(?:_[a-z0-9_]+)?|block2|dispatch2|security_framework|cocoa|core_foundation|core_graphics)::/;

  for (const full of walkRustFiles(rsRoot)) {
    const rel = full.slice(repoRoot.length + 1).replace(/\\/g, '/');
    if (rel.startsWith('src-tauri/src/platform/')) continue;
    const raw = readFileSync(full, 'utf8');
    const code = stripRustComments(raw);
    const lines = code.split(/\r?\n/);
    let winMatched = false;
    let macMatched = false;

    for (let i = 0; i < lines.length; i += 1) {
      if (winCrateRe.test(lines[i])) {
        winMatched = true;
        if (!LEGACY_PLATFORM_ALLOWLIST.has(rel)) {
          winViolations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
        }
      }
      if (macCrateRe.test(lines[i])) {
        macMatched = true;
        if (!LEGACY_MACOS_ALLOWLIST.has(rel)) {
          macViolations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
        }
      }
    }

    for (const m of code.matchAll(/#\[cfg(?:_attr)?\s*\(/g)) {
      const start = m.index;
      let i = start + m[0].length - 1;
      let depth = 0;
      while (i < code.length) {
        if (code[i] === '(') depth += 1;
        else if (code[i] === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
        i += 1;
      }
      const attr = code.slice(start, i + 1);
      const lineNo = code.slice(0, start).split('\n').length;
      if (/\bwindows\b/.test(attr)) {
        winMatched = true;
        if (!LEGACY_PLATFORM_ALLOWLIST.has(rel)) {
          winViolations.push(`${rel}:${lineNo}: ${attr.replace(/\s+/g, ' ').trim()}`);
        }
      }
      if (/\bmacos\b/.test(attr)) {
        macMatched = true;
        if (!LEGACY_MACOS_ALLOWLIST.has(rel)) {
          macViolations.push(`${rel}:${lineNo}: ${attr.replace(/\s+/g, ' ').trim()}`);
        }
      }
    }

    if (winMatched && LEGACY_PLATFORM_ALLOWLIST.has(rel)) winAllowlistHits.add(rel);
    if (macMatched && LEGACY_MACOS_ALLOWLIST.has(rel)) macAllowlistHits.add(rel);
  }

  if (winViolations.length > 0) {
    console.error('跨平台边界违规（platform/ 外禁止出现 #[cfg(*windows*)] 或 windows:: 调用）：');
    for (const v of winViolations) console.error(`  - ${v}`);
  }
  if (macViolations.length > 0) {
    console.error('跨平台边界违规（platform/ 外禁止新增 #[cfg(*macos*)] 或 objc2/macOS crate 调用）：');
    for (const v of macViolations) console.error(`  - ${v}`);
  }
  if (winViolations.length > 0 || macViolations.length > 0) return false;

  const staleWin = [...LEGACY_PLATFORM_ALLOWLIST].filter((f) => !winAllowlistHits.has(f));
  if (staleWin.length > 0) {
    console.log(`Windows 跨平台白名单可缩减：${staleWin.join(', ')}`);
  }
  const staleMac = [...LEGACY_MACOS_ALLOWLIST].filter((f) => !macAllowlistHits.has(f));
  if (staleMac.length > 0) {
    console.log(`macOS 跨平台白名单可缩减：${staleMac.join(', ')}`);
  }
  console.log(
    `跨平台边界 OK：全仓扫描通过（历史白名单 Win ${winAllowlistHits.size} / macOS ${macAllowlistHits.size}）`,
  );
  return true;
}

function checkFileSizeGuardrail(includeBranchDiff = false) {
  const { all, added } = getChangedFiles({ includeBranchDiff });
  const hardErrors = [];
  const softWarnings = [];
  for (const f of all) {
    if (!/\.(rs|ts|tsx|css)$/.test(f) || f.startsWith('src/i18n/')) continue;
    const raw = readFileSync(join(repoRoot, f), 'utf8').replace(/\r?\n$/, '');
    const lines = raw ? raw.split(/\r?\n/).length : 0;
    if (added.has(f)) {
      if (lines > 1000) hardErrors.push(`${f} (${lines} 行 > 新增上限 1000 行)`);
      else if (lines > 800) softWarnings.push(`${f} (${lines} 行，建议控制在 800 行内)`);
    } else if (lines > 1500) {
      softWarnings.push(`${f} (${lines} 行，存量超大文件，请避免继续膨胀)`);
    }
  }
  if (softWarnings.length > 0) {
    console.log('文件规模提示（非阻塞）：');
    for (const w of softWarnings) console.log(`  ! ${w}`);
  }
  if (hardErrors.length > 0) {
    console.error('新增源码文件超出单文件行数红线：');
    for (const e of hardErrors) console.error(`  - ${e}`);
    return false;
  }
  console.log(`文件规模检查 OK（扫描本次改动 ${all.length} 个文件）`);
  return true;
}

function mapRustFileToFilter(relPath) {
  if (!relPath.startsWith('src-tauri/src/') || !relPath.endsWith('.rs')) return null;
  const inner = relPath.slice('src-tauri/src/'.length, -3);
  if (inner === 'lib' || inner === 'main') return '*ALL*';
  const parts = inner.split('/');
  if (parts[parts.length - 1] === 'mod') parts.pop();
  if (parts.length === 0) return '*ALL*';
  return `${parts.join('::')}::`;
}

function runL0(fullLint = false) {
  runStep('跨平台边界检查 (platform/ 铁律)', checkPlatformBoundary);
  runStep('文件规模门禁 (防单文件膨胀)', () => checkFileSizeGuardrail(fullLint));
  runStep('前后端 IPC / 事件契约检查', () =>
    execBin(process.execPath, ['scripts/check-ipc-contract.mjs']),
  );
  runStep('三语 i18n 完整性 (check-i18n)', () => execBin(process.execPath, ['scripts/check-i18n.mjs']));

  if (fullLint) {
    runStep('ESLint 全量 (--cache)', () =>
      execBin('pnpm', ['exec', 'eslint', '--cache', '--cache-location', eslintCache, '.']),
    );
  } else {
    const { all } = getChangedFiles();
    const feLintTargets = all.filter((f) => /^src\/.*\.(ts|tsx)$/.test(f));
    if (feLintTargets.length > 0) {
      runStep(`ESLint 改动文件 (${feLintTargets.length} 个, --cache)`, () =>
        execBin('pnpm', [
          'exec',
          'eslint',
          '--cache',
          '--cache-location',
          eslintCache,
          ...feLintTargets,
        ]),
      );
    } else {
      console.log('\n[verify:L0] ↷ 无前端 .ts/.tsx 改动，跳过 ESLint');
    }
  }
}

function runL1() {
  runL0(false);
  if (failed) return;

  const { all } = getChangedFiles();
  const feChanged = all.filter(
    (f) =>
      f.startsWith('src/') ||
      f === 'package.json' ||
      f === 'tsconfig.json' ||
      f === 'vite.config.ts',
  );
  const beChanged = all.filter(
    (f) =>
      f.startsWith('src-tauri/src/') ||
      f === 'src-tauri/Cargo.toml' ||
      f.startsWith('src-tauri/migrations/'),
  );

  const shouldRunFe = forceFe || (!forceBe && feChanged.length > 0);
  const shouldRunBe = forceBe || (!forceFe && beChanged.length > 0);

  if (!shouldRunFe && !shouldRunBe) {
    console.log('\n[verify:L1] 工作区无前后端代码改动，L0 通过即完成（可传 --fe / --be 强制跑）');
    return;
  }

  if (shouldRunFe) {
    runStep('TypeScript 增量类型检查 (tsc --noEmit)', () =>
      execBin('pnpm', ['exec', 'tsc', '--noEmit']),
    );
    const vitestTargets = feChanged.filter((f) => f.startsWith('src/'));
    if (vitestTargets.length > 0) {
      runStep(`Vitest 关联单测 (${vitestTargets.length} 个改动源)`, () =>
        execBin('pnpm', [
          'exec',
          'vitest',
          'related',
          ...vitestTargets,
          '--run',
          '--passWithNoTests',
        ]),
      );
    } else {
      runStep('Vitest 全量快测', () => execBin('pnpm', ['exec', 'vitest', 'run']));
    }
  }

  if (shouldRunBe) {
    const okCheck = runStep('Rust 编译检查 (cargo check --lib)', () =>
      execBin('cargo', ['check', '--lib'], tauriDir),
    );
    if (okCheck && !skipRustTest) {
      const filters = new Set();
      let needAll = beChanged.some(
        (f) => f === 'src-tauri/Cargo.toml' || f.startsWith('src-tauri/migrations/'),
      );
      for (const f of beChanged) {
        const flt = mapRustFileToFilter(f);
        if (flt === '*ALL*') needAll = true;
        else if (flt) filters.add(flt);
      }
      if (needAll || filters.size === 0 || filters.size > 6) {
        runStep('Rust 单元测试 (cargo test --lib 全量)', () =>
          execBin('cargo', ['test', '--lib'], tauriDir),
        );
      } else {
        const list = [...filters];
        runStep(`Rust 定向单测 (${list.join(', ')})`, () =>
          execBin('cargo', ['test', '--lib', '--', ...list], tauriDir),
        );
      }
    }
  }
}

function checkBundleBudget() {
  const htmlPath = join(repoRoot, 'dist/index.html');
  if (!existsSync(htmlPath)) {
    console.error('缺少 dist/index.html（请先执行 vite build）');
    return false;
  }
  const html = readFileSync(htmlPath, 'utf8');
  const errors = [];
  if (/lucide-icons-[^"']+\.js/.test(html)) {
    errors.push('dist/index.html 禁止预加载 lucide-icons（会导致轻量浮窗冷启动多加载 >100kB 图标包）');
  }
  const idxMatch = html.match(/<script[^>]+type=["']module["'][^>]+src=["']\.?\/assets\/([^"']+\.js)["']/);
  if (!idxMatch) {
    errors.push('未能从 dist/index.html 解析入口 module script 路径（fail-closed）');
  } else {
    const idxPath = join(repoRoot, 'dist/assets', idxMatch[1]);
    if (!existsSync(idxPath)) {
      errors.push(`dist/index.html 引用的入口文件不存在：dist/assets/${idxMatch[1]}`);
    } else {
      const kb = statSync(idxPath).size / 1000;
      if (kb > 180) {
        errors.push(`入口包 ${idxMatch[1]} 为 ${kb.toFixed(1)} kB（超出上限 180 kB，请检查是否误引 barrel 或合并懒加载块）`);
      }
      const idxCode = readFileSync(idxPath, 'utf8');
      if (/from\s*["']\.\/lucide-icons-[^"']+\.js["']/.test(idxCode)) {
        errors.push(`入口包 ${idxMatch[1]} 禁止静态导入 lucide-icons`);
      }
    }
  }
  if (errors.length > 0) {
    console.error('前端产物体积门禁失败：');
    for (const e of errors) console.error(`  - ${e}`);
    return false;
  }
  console.log('前端产物体积预算 OK（入口无 lucide-icons 预加载/静态依赖且 index <= 180 kB）');
  return true;
}

function runL2() {
  runL0(true);
  runStep('TypeScript 全量检查 (tsc --noEmit)', () => execBin('pnpm', ['exec', 'tsc', '--noEmit']));
  runStep('Vitest 全量单测', () => execBin('pnpm', ['exec', 'vitest', 'run']));
  const okBuild = runStep('Vite 前端生产构建 (vite build)', () => execBin('pnpm', ['exec', 'vite', 'build']));
  if (okBuild) {
    runStep('前端产物体积预算门禁', checkBundleBudget);
  }
  const okCheck = runStep('Rust 编译检查 (cargo check --lib)', () =>
    execBin('cargo', ['check', '--lib'], tauriDir),
  );
  if (okCheck) {
    runStep('Rust 全量单测 (cargo test --lib)', () =>
      execBin('cargo', ['test', '--lib'], tauriDir),
    );
  }
}

function runL3() {
  const suites = {
    bench: {
      title: 'L3-bench: 60s 真磁盘节拍与并发维护压测',
      filters: ['stage3_real_20s_ocr_60s_maintenance_pacing_benchmark'],
    },
    hw: {
      title: 'L3-hw: 本机硬件/抓屏/OCR 冒烟测试',
      filters: [
        'smoke_capture_all',
        'smoke_enumerate',
        'live_hdr_capture_diagnostics',
        'smoke_scan_codes',
        'smoke_scan_barcodes',
        'smoke_glyphs',
        'smoke_regions',
        'smoke_table',
        'live_windows_ocr_check_on_image',
      ],
    },
    live: {
      title: 'L3-live: 联网翻译与邮箱联机测试',
      filters: ['youdao_live', 'index_translate_live', 'smoke_http_template', 'smoke_connect'],
    },
  };
  const target = suites[suite];
  if (!target) {
    console.error(`未知 L3 子档：${suite}（支持：bench | hw | live）`);
    process.exit(2);
  }
  runStep(target.title, () =>
    execBin('cargo', ['test', '--lib', '--', '--ignored', '--nocapture', ...target.filters], tauriDir),
  );
}

const totalStart = performance.now();
if (level === 'l0') runL0(false);
else if (level === 'l1') runL1();
else if (level === 'l2') runL2();
else if (level === 'l3') runL3();
else {
  console.error(`未知层级：${level}（支持：l0 | l1 | l2 | l3）`);
  process.exit(2);
}

const totalMs = performance.now() - totalStart;
console.log(`\n================ [verify:${level.toUpperCase()} 摘要] ================`);
for (const r of results) {
  console.log(`  ${r.ok ? '✔' : '✖'} ${r.name.padEnd(42)} ${fmtSec(r.elapsed)}`);
}
console.log(`  总耗时：${fmtSec(totalMs)} | 结论：${failed ? 'FAIL' : 'PASS'}`);
console.log('======================================================');
process.exit(failed ? 1 : 0);
