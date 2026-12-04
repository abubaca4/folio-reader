# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 3 Complete — Ready for Phase 4.1 (Multi-Source Cloud Storage & Dropbox)
- **Active Task**: Pre-Phase 4 navigation & FB2 rendering fidelity complete (overlay Back-swipe stack, FB2 Front Matter chapter 0 with `PARSER_VERSION = 3`, semantic FB2 styling without `<hr>`, and normalized ISO-639-1 `lang`)

## Active Work Plan (File-Level)

Goal: Implement overlay history back-stack, FB2 Front Matter chapter 0, clean FB2 semantic tag styling, and ISO-639-1 book `lang` normalization before Phase 4.1.

- [x] `src/router/overlayHistory.ts` — centralized `history.pushState` / `popstate` overlay stack + `useOverlayBackHandler` (single, nested, and same-commit replacement overlays)
- [x] `src/components/reader/ReaderView.tsx`, `src/components/reader/BookPropertiesModal.tsx`, `src/components/ConfirmDialog.tsx`, `src/App.tsx` — wire `useOverlayBackHandler` across Side Drawer, TOC, Search, Jump-To, Book Properties, Cover Lightbox, Footnote Overlay, ConfirmDialog, and language menu; apply normalized `lang` on reader container
- [x] `src/utils/bookLanguage.ts` — ISO-639-1 book language normalizer (`ru-RU`/`rus` -> `ru`, `en-US`/`eng` -> `en`, fallback `ru`)
- [x] `src/parsers/registry.ts` — bump `PARSER_VERSION` to `3`
- [x] `src/parsers/fb2Parser.ts` — synthesize FB2 Front Matter chapter 0 (centered cover + page break, title, authors, italic annotation, right-aligned series/volume), render `<empty-line/>` as `<div class="fb2-empty-line">`, avoid duplicate title blocks, normalize `language`
- [x] `src/styles/app.css` — style FB2 Front Matter, `.fb2-empty-line`, centered `.fb2-chapter-title`/`.fb2-subtitle` (`border-bottom: none`), `.fb2-epigraph`, right-aligned italic `.fb2-text-author`, `.fb2-poem`/`.fb2-stanza`/`.fb2-verse`
- [x] `src/router/hashRouter.test.ts`, `src/parsers/parsers.test.ts`, `src/reader/reader.test.ts` — fast Vitest regression tests for overlay back-stack, FB2 front matter, `<empty-line/>` without `<hr>`, and language normalization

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

### Phase 4 — Multi-Source Cloud Storage (`BookSourceProvider` + `SyncProvider`), Dropbox & 3-Tier Book Matching
- [ ] **4.1 Provider Interfaces & 3-Tier Book Identity**: Decoupled `BookSourceProvider` (multi-source) & `SyncProvider` (single sync backend) interfaces, 3-tier book identity matcher (`contentHash` → `pathSuffix` → `fileName` + metadata) in `src/sync/bookIdentity.ts` with Vitest unit tests
- [ ] **4.2 Dropbox Adapter & Sync Engine**: Pure client-side PKCE OAuth (`token_access_type=offline`, runtime `redirectUri`, configurable `appKey`), Dropbox `BookSourceProvider` + `SyncProvider`, manual per-source `catalog-<sourceId>.json.gz`, `progress-index.json.gz`, `recent.json`, `states/<bookId>.json`, `settings.json`, periodic/manual offline-safe 3-way sync, background remote file update detection
- [ ] **4.3 Phase 4b Follow-Up Providers**: **Google Drive (`drive.appdata`)** dedicated `SyncProvider` and **WebDAV (NAS/Nextcloud)** `BookSourceProvider` + `SyncProvider` (with `nginx` CORS docs in `README.md`)

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Last Commit**: `a295cea` -> Overlay Back-swipe history stack (`overlayHistory.ts`), FB2 Front Matter chapter 0 (`PARSER_VERSION = 3`), FB2 semantic tag styling (no `<hr>` for `<empty-line/>`), and normalized ISO-639-1 `lang` for Russian hyphenation
- **Passing Commands**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 6 files, 59 tests in 5.12s), `npm run build` (`dist/assets/parser.worker-*.js`, Workbox `dist/sw.js` with 14 precached entries)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified direct startup resume into non-fullscreen Reader view (`topbar` omitted), unified Bottom Control Bar (all 5 buttons with SVG icons + visible labels at `1280px`; icons-only with hidden labels at `390px`), Side Drawer (`9` icon-equipped action buttons without duplicate Theme switcher, plus Reading Mode / Page Flip Cover animation / Language selector / Font Size controls), Settings topbar + numeric `charsPerPage` input, mobile `chapter-scroll` `window` scrolling (`window.scrollY = 200`) with smooth downward bottom-bar retraction (`--mobile-bottom-offset: 89px -> 49px`) and full-width alignment (`363.2px`).
  - **Mozilla Firefox** (`playwright-firefox`, `1280x800` & `390x844`, Phase 3): 0 console errors; verified independent Light Sepia preset (`#f6eedb`), `Synthetic Multi-Chapter EPUB` rendering in Continuous & Paginated (`487/487`) mobile modes (`scrollWidth === 390`), `en`/`ru` full Settings localization, and `localStorage` persistence across reload.

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin Phase 4 / Milestone 4.1 — implement decoupled `BookSourceProvider` & `SyncProvider` interfaces (`src/storage/`) and 3-tier book identity matcher (`contentHash` → `pathSuffix` → `fileName` + metadata) in `src/sync/bookIdentity.ts` with Vitest unit tests.
