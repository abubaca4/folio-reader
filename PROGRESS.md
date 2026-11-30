# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 3 Complete — Ready for Phase 4 (Cloud Storage `StorageProvider` + WebDAV & Sync)
- **Active Task**: Phase 4 / Milestone 4.1 — `StorageProvider` interface, WebDAV adapter (`PROPFIND`, `GET` stream, `PUT`, `MKCOL`, `DELETE`, `HEAD`), connection UI, `README.md` nginx CORS snippet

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
- [x] **3.1 Theme Profiles**: 3-state selector (`Light`/`Dark`/`Auto`), independent customizable Light & Dark profiles, Day/Sepia/Night/AMOLED Black (`#000000`) presets
- [x] **3.2 Typography & Layout**: CSS custom properties for Body Text / Headings / Status Bar & Footnotes (family, size, weight/bold, italic, letter spacing, line height), margins, indent, alignment (`left`/`justify`), `hyphens: auto`, Wake Lock, desktop max-width slider (`600–1000 px`) & shortcuts
- [x] **3.3 Custom Assets & Complete i18n**: Cached custom fonts (`FontFace` API, `.ttf`/`.otf`/`.woff2`) & background textures (`Blob`, `.jpg`/`.png`/`.webp`) in IndexedDB `customAssets` store (`DB_VERSION = 2`), persisted language preference (`Auto`/`en`/`ru`), full `en`/`ru` localization parity

### Phase 4 — Cloud Storage (`StorageProvider` + WebDAV) & Sync
- [ ] **4.1 StorageProvider & WebDAV**: `StorageProvider` interface, WebDAV adapter (`PROPFIND`, `GET` stream, `PUT`, `MKCOL`, `DELETE`, `HEAD`), connection UI, `README.md` nginx CORS snippet
- [ ] **4.2 Cloud Sync Engine**: `.cloudreader/` schema (`catalog.json.gz`, `progress-index.json.gz`, `recent.json`, `states/<pathHash>.json`, `settings.json`), offline queue, conflict resolution (`resolveStateConflict`), remote file update detection & anchor re-resolution

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Last Commit**: `8b05869` (Phase 3 + FB2 streaming parser recovery fix) -> FB2 TOC extraction & `PARSER_VERSION` auto re-parse fix
- **Passing Commands**: `npm run typecheck`, `npm test` (6 files, 27 tests — including real FB2 TOC regression tests for `test-books/01_Devyat_printsev_Ambera.fb2`, `test-books/Властелин колец(1-3).fb2`, `test-books/-cherie-_dni_maroderov_46765.zip`, nested `<poem><title>` isolation, and `PARSER_VERSION` worker auto re-parse preserving `ReadingAnchor`), `npm run build` (`dist/assets/parser.worker-*.js`, Workbox `dist/sw.js` with 14 precached entries)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800`): 0 console errors; configured independent Light (`Sepia` `#f6eedb`) and Dark (`AMOLED Black` `#000000`) profiles, desktop column max-width (`880 px`), `justify` alignment, `hyphens: auto`, verified live `01_Devyat_printsev_Ambera.fb2` (`lang="ru"`) in AMOLED Black (`#000000`) and cycled `Dark -> Auto -> Light` back to Sepia (`#f6eedb`) with zero pagination overflow (`582/582`).
  - **Mozilla Firefox** (`playwright-firefox`, `1280x800` & `390x844`): 0 console errors; verified independent Light Sepia preset (`#f6eedb`), `Synthetic Multi-Chapter EPUB` rendering in Continuous & Paginated (`487/487`) mobile modes (`scrollWidth === 390`), `en`/`ru` full Settings localization, and `localStorage` persistence of language + theme across page reload.

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin Phase 4 / Milestone 4.1 — implement `StorageProvider` (`src/storage/StorageProvider.ts`), the concrete WebDAV adapter (`PROPFIND`, `GET` stream, `PUT`, `MKCOL`, `DELETE`, `HEAD`), WebDAV connection settings UI, and `nginx` CORS documentation in `README.md`.
