# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 1 Complete — Ready for Phase 2 (Reader Engine, Navigation & Ergonomics)
- **Active Task**: Phase 2 / Milestone 2.1 — Paginated, Chapter Scroll, and Virtualized Continuous Scroll reading modes

## Phase Checklist

### Phase 1 — App Shell, Local Storage & Streaming Parsers
- [x] **1.1 Project Scaffold**: Vite (`base: './'`) + TypeScript (strict) + Preact + `vite-plugin-pwa` (relative paths) + Vitest + i18n (`en`/`ru`) + `src/platform/` abstraction + hash-based app shell
- [x] **1.2 Local Storage & Cache**: OPFS `LocalFileStore` + IndexedDB schema (`idb`) + LRU eviction + pinning + `navigator.storage.estimate()` / `persist()`
- [x] **1.3 Streaming Parsers & Archives**: `BookFormatParser` registry + Web Worker streaming FB2 parser (`saxes`) + random-access EPUB parser (`@zip.js/zip.js`) + ZIP filename codepage handling (`Auto`/`UTF-8`/`CP866`/`Windows-1251`) + single/multi-book archive support + `pathHash` SHA-256
- [x] **1.4 Local Loader UI, Synthetic Generator & Phase 1 Verification**: Local drag-and-drop / file picker / dev `test-books/` loader, cache status/pinning/quota UI, basic chapter/metadata inspection view, `scripts/generate-test-books.mjs`, full Playwright verification in Firefox & Edge (desktop `1280x800` & mobile `390x844`) including `test-books/`

### Phase 2 — Reader Engine, Navigation & Ergonomics
- [ ] **2.1 Three Reading Modes**: Paginated (Slide/Fade/None, zero vertical overflow), Chapter Scroll, Virtualized Continuous Book Scroll
- [ ] **2.2 Anchoring & Interactions**: Composite `ReadingAnchor` + fuzzy resolution, invisible 9-zone tap grid, swipe/keyboard navigation
- [ ] **2.3 Footnotes & Chrome**: Inline blue superscript markers, paginated bottom-of-page preview, responsive footnote overlay, top/bottom bars, compact chapter header, chapter-tick progress bar
- [ ] **2.4 Navigation Tools**: Hierarchical TOC (Expand/Collapse All, chapter stats), in-book search, Jump to %/Page dialog, Book Properties dialog

### Phase 3 — Theming, Custom Assets & i18n
- [ ] **3.1 Theme Profiles**: 3-state selector (`Light`/`Dark`/`Auto`), independent customizable Light & Dark profiles, Day/Sepia/Night/AMOLED Black presets
- [ ] **3.2 Typography & Layout**: CSS custom properties for body/headings/status/footnotes, margins, indent, alignment, `hyphens: auto`, Wake Lock, desktop max-width slider & shortcuts
- [ ] **3.3 Custom Assets & Complete i18n**: Cloud/local custom fonts (`FontFace`) & background textures, full `en`/`ru` localization parity

### Phase 4 — Cloud Storage (`StorageProvider` + WebDAV) & Sync
- [ ] **4.1 StorageProvider & WebDAV**: `StorageProvider` interface, WebDAV adapter (`PROPFIND`, `GET` stream, `PUT`, `MKCOL`, `DELETE`, `HEAD`), connection UI, `README.md` nginx CORS snippet
- [ ] **4.2 Cloud Sync Engine**: `.cloudreader/` schema (`catalog.json.gz`, `progress-index.json.gz`, `recent.json`, `states/<pathHash>.json`, `settings.json`), offline queue, conflict resolution (`resolveStateConflict`), remote file update detection & anchor re-resolution

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Last Commit**: `5d1c8bb` (Milestone 1.3) -> Milestone 1.4 commit (pending)
- **Passing Commands**: `npm run typecheck`, `npm test` (4 files, 13 tests), `npm run build` (`dist/assets/parser.worker-*.js`, Workbox `dist/sw.js` with 14 precached entries)
- **Verified Browsers**:
  - **Mozilla Firefox** (`playwright-firefox`, `1280x800` & `390x844`): 0 console errors; verified `-cherie-_dni_maroderov_46765.zip` (30 chapters), `Властелин колец(1-3).fb2` (66 chapters), `synthetic-large-8mb.fb2` (10.0 MB, 120 chapters + footnote modal & `Esc` close), `synthetic-multi-chapter.epub` (40 chapters), zero horizontal overflow on mobile.
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified `01_Devyat_printsev_Ambera.fb2` (13 chapters), `SWvsWH40K.epub` (88 chapters + lazy chapter 2 load), `Michael Sisa - Легенда об Архимаге (Новелла).epub` (655.1 MB, 334 chapters + lazy chapter 2 load + cover render), book pinning & unpinned cache eviction, zero horizontal overflow on mobile.

## Known Issues & Exact Next Step

- **Known Issues**: None. (Note: `WebPlatformAdapter.requestPersistence()` uses a 300 ms timeout around `navigator.storage.persist()` so Firefox's permission doorhanger never blocks book imports.)
- **Exact Next Step**: Begin Phase 2 / Milestone 2.1 — implement the three reading modes (`Paginated` with Slide/Fade/None transitions and zero vertical overflow, `Chapter Scroll`, and `Virtualized Continuous Book Scroll`).
