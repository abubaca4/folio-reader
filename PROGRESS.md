# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.3a+ — Per-Cloud Configuration (`cloud-config.json`) & Optional Incremental Deep Metadata Catalog
- **Active Task**: Adding per-cloud `cloud-config.json` (`/cloud-config.json` on Dropbox, `.folio-reader/cloud-config.json` on WebDAV) with auto-apply on empty subfolder connections, plus optional manual incremental `metadata-catalog.json.gz` (header-only Range FB2 `<description>` & EPUB `.opf` parsing, traffic confirmation dialog, live cancelable progress saving partial scans, and title/author/series search in `CloudBrowserView`)

## Active Work Plan (File-Level)

Goal: Remember per-cloud folder & catalog preferences cleanly across devices without ever moving/renaming server folders, and offer an opt-in, bandwidth-conscious deep metadata search catalog.

- [x] `src/storage/providers.ts`, `src/storage/cloudConfig.ts`, `src/storage/dropbox/DropboxProvider.ts`, `src/storage/webdav/WebDavProvider.ts`, `src/storage/webdav/types.ts`, `src/storage/connectionStore.ts`, `src/storage/index.ts` — add `cloud-config.json` schema/helpers, `readCloudConfigFile`/`writeCloudConfigFile` on providers (`Dropbox` `/cloud-config.json`, `WebDAV` `.folio-reader/cloud-config.json`), delegate `downloadFileRange` on `LazyWebDavProvider`, add `metadataCatalogEnabled` config, auto-apply on new connections when subfolder is empty, and update config without renaming folders
- [x] `src/parsers/headerMetadata.ts`, `src/sync/metadataCatalog.ts`, `src/sync/index.ts` — implement header-only Range FB2 `<description>` + `@zip.js/zip.js` `HttpRangeZipReader` EPUB `.opf` & FB2.ZIP extractors (with clean fallback), incremental `planMetadataCatalogScan` diffing, local IndexedDB mirror (`syncCache`), remote `metadata-catalog.json.gz` persistence, and cancelable scanner preserving partial progress
- [x] `src/components/library/CloudConnectionsModal.tsx`, `src/components/library/CloudBrowserView.tsx`, `src/components/library/MetadataCatalogScanControl.tsx`, `src/App.tsx`, `src/styles/app.css`, `src/i18n/en.ts`, `src/i18n/ru.ts` — add opt-in "Extended metadata catalog & search" toggle, "Scan / Update metadata catalog" action with traffic warning dialog (`new/modified` count & MB vs. skipped count) & cancelable progress, title/author/series matching + metadata display in `CloudBrowserView`, and cloud config toast on auto-apply
- [x] `src/storage/cloudConfig.test.ts`, `src/sync/metadataCatalog.test.ts`, `src/components/LibraryView.test.ts`, `AGENTS.md`, `docs/ROADMAP.md`, `PROGRESS.md`, `package.json`, `package-lock.json` — add comprehensive Vitest unit tests, note future Authors/Series virtual library views in `docs/ROADMAP.md`, update `AGENTS.md` & `PROGRESS.md`, bump MINOR (`0.32.0`), and verify `npm test` + `npm run build`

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

- **Last Commit**: pending commit of `0.32.0` per-cloud `cloud-config.json` & optional incremental Deep Metadata Catalog (`metadata-catalog.json.gz`) (on top of `635d148`)
- **Passing Commands**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 15 files, 135 tests passed in 7.01s), `npm run build` (0 warnings; `folio-reader@0.32.0`, lazy `dist/assets/MetadataCatalogScanControl-B2H1Dj4t.js` `7.35 kB`, lazy `dist/assets/headerMetadata-NjJghk0N.js` `8.05 kB`, lazy `dist/assets/CloudBrowserView-B6wHn6mv.js` `21.92 kB`, lazy `dist/assets/LibraryView-DousWCXW.js` `36.61 kB`, main entry `dist/assets/index-MA9DypZc.js` `202.67 kB` / `56.33 kB` gzip, `parser.worker-BHdbU3tj.js` `12.41 kB`, 148 modules, `PWA v2.0.0` `dist/sw.js` precaching 43 entries / `880.61 KiB`)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified desktop & mobile Recent-First Library (`Book Cache: 31.8 MB`, tap-to-open rows with `Cached` green badge, Pin icon, `⋮` Context Menu with `Book Properties` / `Remove from cache` / `Remove from history`), bottom-bar `[Menu]` opening Library Side Drawer (`Open from file`, `Open from cloud`, `ZIP Filename Encoding`, `Cloud Connections` with `Books + Sync` & `Sync only` badges), and mobile Settings `touch-action: pan-y` (`scrollWidth === 375` / zero horizontal overflow).
  - **Mozilla Firefox** (`playwright-firefox`, `390x844`): 0 console errors; verified localized Russian (`ru`) mobile Library (`scrollWidth === 390`, slim `Кэш книг` bar, bottom-bar Menu opening Library Side Drawer with `Открыть с устройства`, `Открыть из облака`, and cloud connections).

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin **Phase 4.3b** — implement **Google Drive (`drive.appdata`)** dedicated lazy `SyncProvider` and wire it cleanly into `ConnectionStore` & `CloudConnectionsModal`.
