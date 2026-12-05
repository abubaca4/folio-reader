# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.2a — Cloud Sync Engine, OAuth Callback & Connection Store
- **Active Task**: Implementing Cloud Connection Registry (`connectionStore.ts`), Dropbox OAuth 2.0 PKCE startup callback wiring, Sync Engine (`progress-index.json.gz`, `recent.json`, `states/<bookId>.json`, `settings.json`, offline queue, 3-way conflict handling, background remote file update detection, manual `catalog-<sourceId>.json.gz`), Reader/App lifecycle hooks, and Vitest unit tests

## Active Work Plan (File-Level)

Goal: Implement Phase 4.2a (Cloud Connection Registry, Dropbox PKCE OAuth startup callback, and Cloud Sync Engine with unit tests), stopping cleanly before Phase 4.2b (Library UI Redesign).

- [x] `src/types/book.ts` & `src/storage/db.ts` — add optional cloud identity fields (`sourceId`, `sourceUri`, `contentHash`, `providerHash`, `syncBookId`) on `BookMetadata` and IndexedDB helpers for `states` & `syncQueue` (`listBookStates`, `enqueueSyncItem`, `listSyncQueue`, `deleteSyncQueueItems`, `clearSyncQueue`)
- [x] `src/storage/connectionStore.ts` & `src/storage/index.ts` — implement persistent Cloud Connection Registry (`BookSourceProvider[]` multi-source list + active `SyncProvider` selection) and startup Dropbox PKCE OAuth callback handler (`?code=...&state=...` -> token exchange -> `history.replaceState` cleanup)
- [x] `src/sync/syncEngine.ts`, `src/sync/index.ts` & `src/sync/syncEngine.test.ts` — implement `CloudSyncEngine` (`progress-index.json.gz`, `recent.json` 50–100 items, `states/<bookId>.json`, `settings.json` synced-only filter, offline silent queue, 60s/`visibilitychange`/`pagehide`/close/status-tap triggers, 3-way conflict resolution, background remote file update detection, manual `catalog-<sourceId>.json.gz`) + Vitest test suite
- [x] `src/App.tsx`, `src/storage/settingsStore.ts` & `src/components/reader/ReaderView.tsx` — wire startup OAuth callback handling, `settings` dirty marking + timestamp tracking, and Reader sync triggers (book open conflict check, dirty state queuing, periodic/visibility/close flush, manual status-bar sync, background book update refresh)
- [x] Run `npm run typecheck`, `npm test`, and `npm run build`, update `PROGRESS.md` & `AGENTS.md` (if needed), and commit Phase 4.2a before stopping ahead of Phase 4.2b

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
- [x] **4.2a Cloud Sync Engine, OAuth Callback & Connection Store**: Persistent multi-source `ConnectionStore` (`src/storage/connectionStore.ts`), startup Dropbox PKCE callback (`?code=...&state=...` -> `history.replaceState`), `CloudSyncEngine` (`progress-index.json.gz`, `recent.json` 50–100 entries with `sourceUri`, `states/<bookId>.json`, synced-only `settings.json`, offline IndexedDB queue, 60s/`visibilitychange`/`pagehide`/close/status-tap sync, 3-way conflict resolution, background remote update detection, manual `catalog-<sourceId>.json.gz`), unit tests, and `App.tsx`/`ReaderView.tsx` wiring
- [ ] **4.2b Multi-Source Library UI Redesign & Dropbox Connect Flow**: Dropbox connect/disconnect/account config UI, multi-source library & folder browser (Local + Clouds), Recent/Catalog views with download-free `%` & local-only covers, "Cache Offline" / Pin actions, manual "Refresh Catalog" button, and cloud conflict/update UI polish
- [ ] **4.3 Phase 4b Follow-Up Providers**: **Google Drive (`drive.appdata`)** dedicated `SyncProvider` and **WebDAV (NAS/Nextcloud)** `BookSourceProvider` + `SyncProvider` (with `nginx` CORS docs in `README.md`)

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Last Commit**: `3a3f585` -> Phase 4.1 committed; verified Phase 4.2a working tree on top
- **Passing Commands**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 9 files, 81 tests in 5.45s), `npm run build` (`dist/assets/parser.worker-ClNUjj9M.js`, 130 modules, Workbox `dist/sw.js` with 14 precached entries)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified direct startup resume into non-fullscreen Reader view (`topbar` omitted), unified Bottom Control Bar (all 5 buttons with SVG icons + visible labels at `1280px`; icons-only with hidden labels at `390px`), Side Drawer (`9` icon-equipped action buttons without duplicate Theme switcher, plus Reading Mode / Page Flip Cover animation / Language selector / Font Size controls), Settings topbar + numeric `charsPerPage` input, mobile `chapter-scroll` `window` scrolling (`window.scrollY = 200`) with smooth downward bottom-bar retraction (`--mobile-bottom-offset: 89px -> 49px`) and full-width alignment (`363.2px`).
  - **Mozilla Firefox** (`playwright-firefox`, `1280x800` & `390x844`, Phase 3): 0 console errors; verified independent Light Sepia preset (`#f6eedb`), `Synthetic Multi-Chapter EPUB` rendering in Continuous & Paginated (`487/487`) mobile modes (`scrollWidth === 390`), `en`/`ru` full Settings localization, and `localStorage` persistence across reload.

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin **Phase 4.2b** — Multi-Source Library UI Redesign, Dropbox connect/settings controls, multi-source folder browser, `recent.json` / `catalog-<sourceId>.json.gz` views with instant `%` previews, and manual "Refresh Catalog" flow.
