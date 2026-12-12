# Third-Party Notices and Attributions

ClipFlow (DATO OCR) is licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**.
See [LICENSE](./LICENSE) for the full license text.

The **Screen Time & Visual Recall** (`screen_record` / `screen-time`) subsystem incorporates and adapts ideas, algorithms, and source portions from the following open-source projects, in full compliance with their respective licenses:

---

## 1. Patina
- **Upstream**: https://github.com/Ceceliaee/patina
- **License**: MIT License
- **Copyright**: Copyright (c) 2026 Ceceliaee
- **Adapted Components**:
  - Windows foreground window tracking, root-owner & shell-surface filtering, UWP hosted app resolution, idle (`GetLastInputInfo`) tracking, and WASAPI audio session participation detection (`src-tauri/src/platform/windows/screen_track.rs`).
  - Window title dictionary deduplication and deterministic classification rule engine concepts (`src-tauri/migrations/010_screen_record.sql`, `src-tauri/src/storage/screen_record.rs`, `src-tauri/src/screen_record/rules.rs`).

## 2. Drifty
- **Upstream**: https://github.com/edgethink00/drifty
- **License**: GNU Affero General Public License v3.0 (AGPL-3.0)
- **Adapted Components**:
  - Local `Memory.md` atomic living-preference store (`src-tauri/src/screen_record/memory_store.rs`).
  - 4-minute compact activity stream slicing, brief-glance folding, URL/YouTube/Bilibili/social content-level classification rules, and Focus-to-Drift diagnostics (`src/views/screen-time/domain/`).
  - Semantic activity classification and project-grouping prompt templates (`src-tauri/src/screen_record/prompts.rs`).

## 3. ScreenMemoDesktop
- **Upstream**: https://github.com/woijfwefw/ScreenMemoDesktop
- **License**: GNU Affero General Public License v3.0 (AGPL-3.0)
- **Adapted Components**:
  - 256-bit dHash perceptual frame-change deduplication, pre/post browser incognito & privacy guard pipeline, and periodic VLM dynamic event summarization design (`src-tauri/src/screen_record/dedupe.rs`, `src-tauri/src/screen_record/privacy_guard.rs`, `src-tauri/src/screen_record/summarizer.rs`).
  - One-click privacy blur presentation styles (`src/views/screen-time/privacy.css`).

## 4. Dayflow
- **Upstream**: https://github.com/JerryZLiu/Dayflow
- **License**: MIT License
- **Copyright**: Copyright (c) 2025–2026 Jerry Liu (Dayflow)
- **Adapted Components**:
  - Automatic Timeline Master-Detail card hierarchy, 5-category pastel pills, embedded 16:9 media summary with bolded metrics, and Focus/Distractions dual meters (`src/views/screen-time/moments/DayflowTimelineView.tsx`).
  - 5-card Weekly Review visualization system: bipolar focus/distraction heatmap, chronological time distribution strips, nested squarified treemap, hub-and-orbit app interaction graph, and gradient-ribbon Sankey (`src/views/screen-time/overview/OverviewWeek.tsx`, `src/views/screen-time/overview/dayflowLayout.ts`).

## 5. Other Open-Source Dependencies
All Rust crates and npm packages retain their original licenses as declared in `src-tauri/Cargo.toml` and `package.json`.
