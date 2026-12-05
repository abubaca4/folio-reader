# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.2 — Cross-Device Sync & Mobile Modal Fixes
- **Active Task**: Fixing mobile Cloud Connections modal header layout, cross-device Dropbox `relativePath` resolution (`cloud/<sourceId>/` prefix & case preservation), full initial/manual sync of pre-existing local book states, and Library Drawer Sync loading + toast feedback

## Active Work Plan (File-Level)

Goal: Fix the 4 reported Phase 4.2 sync & UI issues with regression tests before moving to Phase 4.3.

- [x] `src/components/library/CloudConnectionsModal.tsx` & `src/styles/app.css` — stack Sync Backend selector and `+ Add Dropbox Account` vertically under `@media (max-width: 640px)` with `overflow-x: hidden` while preserving side-by-side desktop layout
- [x] `src/sync/cloudBookLoader.ts`, `src/sync/syncEngine.ts`, `src/components/LibraryView.tsx` & `src/storage/providers.ts` — keep clean case-preserving remote `relativePath` in `recent.json`/`states/<bookId>.json`/`checkRemoteBookUpdate`, strip any legacy `cloud/<sourceId>/` prefix defensively, and resolve connected provider by `sourceId`/`accountLabel`/`providerType` when opening cloud-only Recent items on a second device
- [x] `src/sync/syncEngine.ts` & `src/sync/syncEngine.test.ts` — add `fullPush` support on initial connect & manual sync to upload all pre-existing local book states (`states/<bookId>.json`, `progress-index.json.gz`, `recent.json`, `settings.json`), pull `recent.json` on `forcePull`, and add Vitest regression tests
- [x] `src/components/library/LibrarySideDrawer.tsx`, `src/components/LibraryView.tsx`, `src/components/reader/ReaderView.tsx`, `src/i18n/en.ts`, `src/i18n/ru.ts` & `src/components/LibraryView.test.ts` — add spinning loading state + result toast on Library Drawer Sync button and verify cross-device cloud path + fullPush tests
- [x] Run `npm run typecheck`, `npm test`, and `npm run build`, update `PROGRESS.md`, and commit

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
- [x] **4.2b Multi-Source Library UI Redesign & Dropbox Connect Flow**: Recent-First Library Home Screen, slim Top Book Cache bar with clear confirmation, tap-to-open rows with green `Cached` badge vs. cloud source indicator, Pin icon, long-press/right-click/`⋮` Context Menu (`Book Properties`, `Remove from cache`, `Remove from history`), Library Side Drawer in bottom-bar Menu slot (`Open from file`, `Open from cloud`, Cloud Connections with `"Books + Sync"` / `"Sync only"` capability badges, ZIP encoding), and `CloudBrowserView` (`catalog-<sourceId>.json.gz` + live fallback, Refresh Catalog button, download-free `%` preview, cache/pin offline)
- [ ] **4.3 Phase 4b Follow-Up Providers**: **Google Drive (`drive.appdata`)** dedicated `SyncProvider` and **WebDAV (NAS/Nextcloud)** `BookSourceProvider` + `SyncProvider` (with `nginx` CORS docs in `README.md`)

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Last Commit**: `6f7fefe` (Phase 4.2 bugfix & UX polish) -> committing Phase 4.2 cross-device sync, `fullPush`, mobile modal layout & drawer sync feedback fixes
- **Passing Commands**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 10 files, 90 tests passed in 5.43s), `npm run build` (`dist/assets/parser.worker-uJBzVPvC.js`, 135 modules, Workbox `dist/sw.js` with 14 precached entries)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified desktop & mobile Recent-First Library (`Book Cache: 31.8 MB`, tap-to-open rows with `Cached` green badge, Pin icon, `⋮` Context Menu with `Book Properties` / `Remove from cache` / `Remove from history`), bottom-bar `[Menu]` opening Library Side Drawer (`Open from file`, `Open from cloud`, `ZIP Filename Encoding`, `Cloud Connections` with `Books + Sync` & `Sync only` badges), and mobile Settings `touch-action: pan-y` (`scrollWidth === 375` / zero horizontal overflow).
  - **Mozilla Firefox** (`playwright-firefox`, `390x844`): 0 console errors; verified localized Russian (`ru`) mobile Library (`scrollWidth === 390`, slim `Кэш книг` bar, bottom-bar Menu opening Library Side Drawer with `Открыть с устройства`, `Открыть из облака`, and cloud connections).

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin **Phase 4.3** — implement **Google Drive (`drive.appdata`)** dedicated `SyncProvider` and **WebDAV (NAS/Nextcloud)** `BookSourceProvider` + `SyncProvider` (including `nginx` CORS docs in `README.md`), and wire them cleanly into `ConnectionStore` & Library Side Drawer.
