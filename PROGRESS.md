# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 2 Complete — Ready for Phase 3 (Theming, Custom Assets & i18n)
- **Active Task**: Phase 3 / Milestone 3.1 — 3-state theme selector (`Light`/`Dark`/`Auto`), independent customizable Light & Dark profiles, Day/Sepia/Night/AMOLED Black presets

## Phase Checklist

### Phase 1 — App Shell, Local Storage & Streaming Parsers
- [x] **1.1 Project Scaffold**: Vite (`base: './'`) + TypeScript (strict) + Preact + `vite-plugin-pwa` (relative paths) + Vitest + i18n (`en`/`ru`) + `src/platform/` abstraction + hash-based app shell
- [x] **1.2 Local Storage & Cache**: OPFS `LocalFileStore` + IndexedDB schema (`idb`) + LRU eviction + pinning + `navigator.storage.estimate()` / `persist()`
- [x] **1.3 Streaming Parsers & Archives**: `BookFormatParser` registry + Web Worker streaming FB2 parser (`saxes`) + random-access EPUB parser (`@zip.js/zip.js`) + ZIP filename codepage handling (`Auto`/`UTF-8`/`CP866`/`Windows-1251`) + single/multi-book archive support + `pathHash` SHA-256
- [x] **1.4 Local Loader UI, Synthetic Generator & Phase 1 Verification**: Local drag-and-drop / file picker / dev `test-books/` loader, cache status/pinning/quota UI, basic chapter/metadata inspection view, `scripts/generate-test-books.mjs`, full Playwright verification in Firefox & Edge (desktop `1280x800` & mobile `390x844`) including `test-books/`

### Phase 2 — Reader Engine, Navigation & Ergonomics
- [x] **2.1 Three Reading Modes**: Paginated (`Slide`/`Fade`/`None` transitions, zero vertical overflow), Chapter Scroll (`Prev`/`Next` chapter navigation), and Virtualized Continuous Book Scroll (`active ± 1` mounted chapters + estimated spacers)
- [x] **2.2 Anchoring & Interactions**: Composite `ReadingAnchor` (`chapterId`, `chapterIndex`, `blockIndex`, `charOffset`, `contextBefore`/`contextAfter`, `globalPercent`) + fuzzy context resolution, invisible 9-zone tap grid (configurable in Settings), horizontal swipe, pinch-to-zoom, desktop keyboard controls
- [x] **2.3 Footnotes & Chrome**: Inline blue superscript markers, paginated-only bottom-of-page footnote preview bar, responsive footnote overlay with scroll progress counter, Top Action Bar, Compact Chapter Header, Chapter-Tick Progress Bar, Bottom Status Bar (`%`, virtual page, title/author, sync status, clock), fullscreen mode
- [x] **2.4 Navigation Tools**: Hierarchical TOC with `Expand All` / `Collapse All`, current chapter highlight & stats (`page`, `%`, `length`), bookmarks list & toggle, in-book search (FB2 + streaming EPUB ZIP scan) with match jump, Jump to `%`/Page dialog with slider, Book Properties modal with cover & pin toggle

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

- **Last Commit**: `e77d9fd` (Milestone 1.4) -> Phase 2 commit (pending below)
- **Passing Commands**: `npm run typecheck`, `npm test` (5 files, 18 tests), `npm run build` (`dist/assets/parser.worker-*.js`, Workbox `dist/sw.js` with 14 precached entries)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified `synthetic-large-8mb.fb2` (10.0 MB, 120 chapters) across Paginated (`scrollHeight === clientHeight`, zero overflow at 584 px / 553 px / 517 px), Chapter Scroll, and Continuous Scroll (`active ± 1` virtualization with spacers), bottom footnote preview ONLY in Paginated mode, inline footnote overlay + `Esc`, TOC stats + chapter jump + history back, bookmark save, in-book search (`[25.10]` -> exact page `[3/80]`), Jump-To `65%`, Book Properties, fullscreen (`f` / `Esc`), and mobile 9-zone tap grid (next page & fullscreen toggle, `scrollWidth === 390`).
  - **Mozilla Firefox** (`playwright-firefox`, `1280x800` & `390x844`): 0 console errors; verified `synthetic-multi-chapter.epub` (40 chapters) across Paginated (`scrollHeight === clientHeight` at 553 px / 551 px), footnote preview on chapter 1, uncached EPUB streaming search (`[20.2]`), Continuous Scroll `active ± 1` virtualization (`[18, 19, 20]`, spacers, `scrollTop = 91989`), zero mobile horizontal overflow (`390`), and `en`/`ru` Settings & 9-zone tap grid localization.

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin Phase 3 / Milestone 3.1 — implement 3-state theme selector (`Light`/`Dark`/`Auto`), independent Light & Dark customizable profiles, and Day / Sepia / Night / AMOLED Black presets wired through CSS custom properties.
