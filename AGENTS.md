# AGENTS.md

- Read the relevant code before making changes. Understand existing architecture, conventions, and constraints rather than assuming how the repository works.
- Prefer the smallest correct implementation. Avoid speculative abstractions, unnecessary dependencies, redundant helpers, and unrelated refactoring.
- Fix underlying causes rather than masking symptoms with workarounds, special cases, or suppressed errors.
- Preserve existing behavior unless the task explicitly requires changing it. Consider regressions, edge cases, and failure paths.
- For performance-sensitive changes, measure before and after under comparable conditions. Consider memory usage, latency, and throughput where relevant.
- Review the entire diff before finishing. Remove debugging code, dead code, unnecessary changes, and temporary artifacts.
- Do not claim completion until the implementation has been verified against the actual requirements.

## Stratified Verification (L0–L3)

Always source `../env.ps1` on Windows (or invoke `..\verify.ps1`) so all caches stay off `C:`. Use the smallest appropriate verification tier during iteration and run `L2` before merge/completion:

- **L0 (`pnpm check:l0` / `..\verify.ps1 L0`, < 5s)**: Platform boundary (`platform/` isolation), file-size guardrails, 3-locale i18n check (`check-i18n.mjs`), and cached ESLint on changed files. No Rust compile or Vite bundle.
- **L1 (`pnpm check:l1` / `..\verify.ps1 L1`, < 1m)**: Runs L0 + incremental `tsc --noEmit` + `vitest run --related` for changed frontend files + `cargo check --lib` and targeted `cargo test --lib -- <changed_modules>` for changed Rust modules.
- **L2 (`pnpm check:l2` / `..\verify.ps1 L2`, ~1.5–2m)**: Full merge gate — full cached ESLint, 3-locale i18n, `tsc --noEmit`, all Vitest suites, `vite build`, `cargo check --lib`, and all Rust unit tests.
- **L3 (`..\verify.ps1 L3 -Suite bench|hw|live`)**: Real-environment acceptance only before risky changes or releases (`bench`: 60s disk pacing stress, `hw`: local screen/OCR hardware smoke, `live`: online APIs).

## Debugging vs Release Builds

- For day-to-day verification, use `..\update-dev-app.ps1` (auto-skips frontend rebuild when `dist/` is up to date; pass `-ForceFrontend` to force). Never use `build-portable.ps1` or `release.mjs` (`lto = true`) during routine iteration.
