# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.3a+ — Non-Blocking Worker Search ("By metadata"), Unified WebDAV Directory & History Stats
- **Active Task**: Moving `CloudBrowserView` search & sorting into a dedicated Web Worker with incremental 60-item rendering and "By metadata" search toggle, consolidating WebDAV sync/config/catalog files under the single sync directory with deterministic per-source catalog files + cross-device auto-fetch, and counting full unpacked `progressIndex` in `SettingsView` stats

## Active Work Plan (File-Level)

Goal: Keep search responsive at 60 fps on 2,600+ book libraries with strict separation between filename search and catalog metadata search, prevent multi-source catalog collisions inside one WebDAV folder, and show accurate reading history stats.

- [x] `src/workers/cloudSearchCore.ts`, `src/workers/cloudSearch.worker.ts`, `src/components/library/cloudSearchClient.ts`, `src/components/library/CloudBrowserView.tsx`, `src/styles/app.css`, `src/i18n/en.ts`, `src/i18n/ru.ts` — move search filtering & sorting into a dedicated Web Worker (pre-normalized lowercase fields, ~200ms debounce, monotonic `requestId` cancellation), add incremental 60-item `IntersectionObserver` rendering, and add a dedicated "By metadata" search toggle strictly separating filename/folder search from catalog metadata (`title`/`authors`/`series`) search
- [x] `src/storage/cloudConfig.ts`, `src/storage/providers.ts`, `src/storage/webdav/WebDavProvider.ts`, `src/storage/dropbox/DropboxProvider.ts`, `src/storage/connectionStore.ts`, `src/sync/metadataCatalog.ts`, `src/components/library/MetadataCatalogScanControl.tsx`, `src/components/library/CloudBrowserView.tsx` — consolidate WebDAV `cloud-config.json` & `catalogs/...` inside the single sync directory (`.cloudreader/` default, with legacy `.folio-reader/` fallback), isolate per-source catalogs into `catalogs/metadata-<sourceKey>.json.gz` using deterministic `(providerType, accountIdOrUrl, normalizedBooksSubfolder)` keys + legacy fallback/migration, and auto-fetch remote catalog changes into IndexedDB across devices when `lastIndexedAt`/`eTag` updates
- [x] `src/storage/db.ts`, `src/components/SettingsView.tsx` — include all non-tombstone entries and unpacked JSON byte size from `progressIndex` in `estimateAppServiceData()` and `SettingsView` storage stats
- [x] `src/workers/cloudSearchCore.test.ts`, `src/sync/metadataCatalog.test.ts`, `src/storage/cloudConfig.test.ts`, `src/components/SettingsView.test.ts`, `src/components/LibraryView.test.ts`, `src/reader/reader.test.ts`, `AGENTS.md`, `PROGRESS.md`, `package.json`, `package-lock.json` — add Vitest tests for 2,600+ book worker search + stale requestId + 60-item slicing, per-source WebDAV catalog isolation + legacy migration, and unpacked `progressIndex` stats; update docs, bump patch (`0.32.1`), run `npm test` & `npm run build`, and commit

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
- [x] **4.2a Cloud Sync Engine, OAuth Callback & Connection Store**: Persistent multi-source `ConnectionStore` (`src/storage/connectionStore.ts`), startup Dropbox PKCE callback (`?code=...&state=...` -> `history.replaceState`), `CloudSyncEngine` (single unified `progress-index.json.gz` with inline `anchor`/`bookmarks`/overrides + history + `%` + tombstones + `sourceUri`, synced-only `settings.json`, offline IndexedDB queue, 60s/`visibilitychange`/`pagehide`/close/status-tap sync, 3-way conflict resolution, background remote update detection, manual `catalog-<sourceId>.json.gz`), unit tests, and `App.tsx`/`ReaderView.tsx` wiring
- [x] **4.2b Multi-Source Library UI Redesign & Dropbox Connect Flow**: Recent-First Library Home Screen, slim Top Book Cache bar with clear confirmation, tap-to-open rows with green `Cached` badge vs. cloud source indicator, Pin icon, long-press/right-click/`⋮` Context Menu (`Book Properties`, `Remove from cache`, `Remove from history`), Library Side Drawer in bottom-bar Menu slot (`Open from file`, `Open from cloud`, Cloud Connections with `"Books + Sync"` / `"Sync only"` capability badges, ZIP encoding), and `CloudBrowserView` (`catalog-<sourceId>.json.gz` + live fallback, Refresh Catalog button, download-free `%` preview, cache/pin offline)
- [/] **4.3 Phase 4b Follow-Up Providers**:
  - [x] **4.3a WebDAV (NAS/Nextcloud)**: Lazy `WebDavProvider` (`BookSourceProvider` + `SyncProvider`), `CloudConnectionsModal` add/edit/test UI, WebDAV server icon, `nginx` CORS docs in `README.md`, and unit/roundtrip tests
  - [ ] **4.3b Google Drive (`drive.appdata`)**: Dedicated `SyncProvider` + Settings/Connections integration

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Last Commit**: pending commit of `0.32.1` Web Worker cloud search ("By metadata" toggle + 60-item slicing), unified WebDAV directory (`catalogs/metadata-<sourceKey>.json.gz`), and full unpacked `progressIndex` stats (on top of `d65759a`)
- **Passing Commands**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 16 files, 139 tests passed in 7.08s), `npm run build` (0 warnings; `folio-reader@0.32.1`, lazy `dist/assets/cloudSearch.worker-HZDFQ4TQ.js` `2.47 kB`, lazy `dist/assets/CloudBrowserView-CWGqXV-A.js` `26.61 kB`, main entry `dist/assets/index-BSGgG8ql.js` `204.82 kB` / `57.02 kB` gzip, 150 modules, `PWA v2.0.0` `dist/sw.js` precaching 44 entries / `892.36 KiB`)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified desktop & mobile Recent-First Library (`Book Cache: 31.8 MB`, tap-to-open rows with `Cached` green badge, Pin icon, `⋮` Context Menu with `Book Properties` / `Remove from cache` / `Remove from history`), bottom-bar `[Menu]` opening Library Side Drawer (`Open from file`, `Open from cloud`, `ZIP Filename Encoding`, `Cloud Connections` with `Books + Sync` & `Sync only` badges), and mobile Settings `touch-action: pan-y` (`scrollWidth === 375` / zero horizontal overflow).
  - **Mozilla Firefox** (`playwright-firefox`, `390x844`): 0 console errors; verified localized Russian (`ru`) mobile Library (`scrollWidth === 390`, slim `Кэш книг` bar, bottom-bar Menu opening Library Side Drawer with `Открыть с устройства`, `Открыть из облака`, and cloud connections).

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin **Phase 4.3b** — implement **Google Drive (`drive.appdata`)** dedicated lazy `SyncProvider` and wire it cleanly into `ConnectionStore` & `CloudConnectionsModal`.
