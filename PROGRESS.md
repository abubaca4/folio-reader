# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 1 — App Shell, Local Storage & Streaming Parsers
- **Active Task**: Milestone 1.4 — Local drag-and-drop / file picker / dev `test-books/` loader, cache/pin UI, chapter & metadata viewer, `scripts/generate-test-books.mjs`, and end-to-end verification in Firefox & Edge against `test-books/`

## Phase Checklist

### Phase 1 — App Shell, Local Storage & Streaming Parsers
- [x] **1.1 Project Scaffold**: Vite (`base: './'`) + TypeScript (strict) + Preact + `vite-plugin-pwa` (relative paths) + Vitest + i18n (`en`/`ru`) + `src/platform/` abstraction + hash-based app shell
- [x] **1.2 Local Storage & Cache**: OPFS `LocalFileStore` + IndexedDB schema (`idb`) + LRU eviction + pinning + `navigator.storage.estimate()` / `persist()`
- [x] **1.3 Streaming Parsers & Archives**: `BookFormatParser` registry + Web Worker streaming FB2 parser (`saxes`) + random-access EPUB parser (`@zip.js/zip.js`) + ZIP filename codepage handling (`Auto`/`UTF-8`/`CP866`/`Windows-1251`) + single/multi-book archive support + `pathHash` SHA-256
- [/] **1.4 Local Loader UI, Synthetic Generator & Phase 1 Verification**: Local drag-and-drop / file picker / dev `test-books/` loader, cache status/pinning/quota UI, basic chapter/metadata inspection view, `scripts/generate-test-books.mjs`, full Playwright verification in Firefox & Edge (desktop `1280x800` & mobile `390x844`) including `test-books/`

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

- **Last Commit**: `334b638` (Milestone 1.2) -> Milestone 1.3 commit (pending)
- **Passing Commands**: `npm run typecheck`, `npm test` (4 files, 13 tests), `npm run build`
- **Verified Browsers**: Microsoft Edge & Mozilla Firefox via Playwright MCP (`1280x800` desktop & `390x844` mobile, 0 console errors)

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Build the Library local book loader (drag-and-drop, file input, ZIP codepage selector, multi-book archive picker, dev `test-books/` streaming loader, cached book list with cover/pin/evict actions) and basic Phase 1 Reader preview (chapter switching, TOC, asset Blob URL rendering, footnote modal, book metadata panel), plus `scripts/generate-test-books.mjs`, then verify against all `test-books/` in Firefox & Edge.
