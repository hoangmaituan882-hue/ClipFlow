# AGENTS.md

- Read the relevant code before making changes. Understand existing architecture, conventions, and constraints rather than assuming how the repository works.
- Prefer the smallest correct implementation. Avoid speculative abstractions, unnecessary dependencies, redundant helpers, and unrelated refactoring.
- Fix underlying causes rather than masking symptoms with workarounds, special cases, or suppressed errors.
- Preserve existing behavior unless the task explicitly requires changing it. Consider regressions, edge cases, and failure paths.
- For performance-sensitive changes, measure before and after under comparable conditions. Consider memory usage, latency, and throughput where relevant.
- Review the entire diff before finishing. Remove debugging code, dead code, unnecessary changes, and temporary artifacts.
- Do not claim completion until the implementation has been verified against the actual requirements.
