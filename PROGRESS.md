# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.1 — Decoupled Storage Interfaces, 3-Tier Book Identity & Dropbox Adapter
- **Active Task**: Fixing mobile edge-scroll in Settings and implementing Phase 4.1 (`BookSourceProvider` & `SyncProvider` interfaces, canonical `sourceUri`, 3-tier `bookIdentity.ts` + sampled `contentHash` + `providerHashes`, `DropboxProvider` with PKCE & App Folder support, unit tests, and Dropbox `README.md` docs)

## Active Work Plan (File-Level)

Goal: Fix mobile outer-margin vertical scroll in Settings and implement Phase 4.1 (decoupled storage provider interfaces, 3-tier book identity matcher, and Dropbox App Folder + PKCE adapter with unit tests and setup documentation), stopping cleanly before Phase 4.2.

- [x] `src/styles/app.css`, `src/styles/tokens.css` & `src/styles/themeAndAssets.test.ts` — fix mobile outer-margin vertical scroll in Settings (`max-width: 100%` on mobile `.main-content`, `touch-action: pan-y`, `overflow-x: clip`, `min-width: 0` on `.settings-columns`/`.card`) + regression test
- [x] `src/storage/providers.ts` & `src/storage/index.ts` — define `CloudFileEntry` (with optional `providerHash?: string`), `BookSourceProvider`, `SyncProvider`, and canonical `sourceUri` helpers (`<accountOrLabel>@<providerType>:/<relativePath>`)
- [x] `src/sync/bookIdentity.ts`, `src/sync/index.ts` & `src/sync/bookIdentity.test.ts` — implement fast sampled `contentHash` (`SHA-256`, full `<= 256 KB` else `size + 64KB head/mid/tail`), `ProgressIndexEntry` (with `sourceUri` & `providerHashes`), 3-tier book identity matcher (`contentHash` → `providerHashes` → `pathSuffix` → `fileName` + metadata), and unit tests
- [x] `src/storage/dropbox/DropboxProvider.ts`, `src/storage/dropbox/DropboxProvider.test.ts` & `src/storage/index.ts` — implement Dropbox `BookSourceProvider` & `SyncProvider` (App Folder root `/` + optional subfolder prefix, PKCE with `token_access_type=offline`, runtime `redirectUri`, `VITE_DROPBOX_APP_KEY` default, `list_folder`/`continue` with `providerHash`, `get_metadata`, `download` stream, `/.cloudreader/` sync files) + mocked `fetch` Vitest suite
- [x] `README.md` & `AGENTS.md` — document Dropbox App Console setup (`App Folder`, public App key only, Permissions, SPA Redirect URIs, `.env.local` `VITE_DROPBOX_APP_KEY`) and align Section 3 sync schema (`providerHash`, `sourceUri`, `providerHashes`)
- [x] Verify `npm run typecheck`, `npm test`, and `npm run build`, finalize `PROGRESS.md`, and commit Phase 4.1 before stopping ahead of Phase 4.2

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

### Phase 4 — Multi-Source Cloud Storage (`BookSourceProvider` + `SyncProvider`), Dropbox & Sync Engine
- [x] **4.1 Interfaces, 3-Tier Book Identity & Dropbox Adapter**: Mobile Settings edge-scroll fix, decoupled `BookSourceProvider` & `SyncProvider` interfaces (`src/storage/providers.ts`), `providerHash` & canonical `sourceUri` (`<accountOrLabel>@<providerType>:/<relativePath>`), sampled `contentHash` & 3-tier `matchBookIdentity` (`src/sync/bookIdentity.ts`), client-side PKCE `DropboxProvider` for App Folder + `/.cloudreader/` (`src/storage/dropbox/DropboxProvider.ts`), unit tests, and Dropbox setup docs in `README.md`
- [ ] **4.2 Sync Engine & Multi-Source Library UI**: Dropbox OAuth callback/connect UI & multi-source folder browser, manual per-source `catalog-<sourceId>.json.gz`, gzipped `progress-index.json.gz`, `recent.json`, `states/<bookId>.json`, `settings.json`, periodic/manual offline-safe 3-way sync, and background remote file update detection
- [ ] **4.3 Phase 4b Follow-Up Providers**: **Google Drive (`drive.appdata`)** dedicated `SyncProvider` and **WebDAV (NAS/Nextcloud)** `BookSourceProvider` + `SyncProvider` (with `nginx` CORS docs in `README.md`)

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Last Commit**: `5efb804` -> Pre-Phase 4.1 typography/fullscreen commit; verified Phase 4.1 working tree on top
- **Passing Commands**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 8 files, 74 tests in 5.60s), `npm run build` (`dist/assets/parser.worker--I35h1lq.js`, Workbox `dist/sw.js` with 14 precached entries)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified direct startup resume into non-fullscreen Reader view (`topbar` omitted), unified Bottom Control Bar (all 5 buttons with SVG icons + visible labels at `1280px`; icons-only with hidden labels at `390px`), Side Drawer (`9` icon-equipped action buttons without duplicate Theme switcher, plus Reading Mode / Page Flip Cover animation / Language selector / Font Size controls), Settings topbar + numeric `charsPerPage` input, mobile `chapter-scroll` `window` scrolling (`window.scrollY = 200`) with smooth downward bottom-bar retraction (`--mobile-bottom-offset: 89px -> 49px`) and full-width alignment (`363.2px`).
  - **Mozilla Firefox** (`playwright-firefox`, `1280x800` & `390x844`, Phase 3): 0 console errors; verified independent Light Sepia preset (`#f6eedb`), `Synthetic Multi-Chapter EPUB` rendering in Continuous & Paginated (`487/487`) mobile modes (`scrollWidth === 390`), `en`/`ru` full Settings localization, and `localStorage` persistence across reload.

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin Phase 4.2 — wire Dropbox OAuth callback/connect flow, Settings cloud source config UI, Multi-Source Library folder/catalog browser (`catalog-<sourceId>.json.gz`), and Sync Engine (`progress-index.json.gz`, `recent.json`, `states/<bookId>.json`, `settings.json`, periodic/manual 3-way sync, background update detection).
