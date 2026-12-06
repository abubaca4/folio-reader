# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.3a+ — Custom Font & Background Asset Cloud Synchronization
- **Active Task**: Synchronizing user-uploaded custom fonts and background textures via `assets-manifest.json` + binary `assets/<id>` in the active `SyncProvider` (10 MB cap, SHA-256 delta sync, deletion tombstones, non-blocking error isolation, and immediate live `FontFace`/background application)

## Active Work Plan (File-Level)

Goal: Keep custom fonts and background textures seamlessly in sync across devices using delta transfers under `assets/<id>`, never bloating `settings.json` and never breaking progress/settings sync on individual asset failures.

- [x] `src/types/reader.ts`, `src/storage/db.ts`, `src/storage/customAssets.ts`, `src/storage/index.ts` — extend `CustomAssetRecord` with `size`, `sha256`, `updatedAt`, and `deleted` tombstone fields; compute SHA-256 on import via `getPlatform().compute.sha256Hex`; preserve tombstones in `deleteCustomAsset` while filtering active listings; add `unregisterFontAssetFromBrowser` & `subscribeCustomAssetsChanged`
- [x] `src/sync/assetSync.ts`, `src/sync/syncEngine.ts`, `src/sync/index.ts` — implement pure `mergeAssetManifests` (`assets-manifest.json`) & `syncCustomAssetsWithProvider` (`assets/<id>` upload/download/delete delta sync with `MAX_SYNC_ASSET_BYTES = 10 MB` cap and non-fatal per-asset error isolation); integrate into normal sync, initial pull, and `switchSyncBackend` (`merge`, `upload-local`, `use-local`, `use-cloud`)
- [x] `src/App.tsx`, `src/components/SettingsView.tsx`, `src/i18n/en.ts`, `src/i18n/ru.ts` — apply newly synced fonts & background textures immediately without reload; show localized `> 10 MB` local-only note & inline badge in SettingsView and concise sync warnings when any single asset fails
- [x] `src/sync/syncEngine.test.ts`, `src/storage/webdav/WebDavProvider.test.ts`, `src/storage/dropbox/DropboxProvider.test.ts`, `AGENTS.md`, `PROGRESS.md`, `package.json`, `package-lock.json` — add Vitest coverage for manifest merge, delta upload/download/skip, tombstones, >10 MB skip, backend switch asset migration, and WebDAV/Dropbox `assets/<id>` paths; update docs, bump MINOR (`0.30.0`), and verify `npm test` + `npm run build`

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

- **Last Commit**: pending commit of `0.30.0` custom font & background texture cloud delta sync (`assets-manifest.json` + `assets/<id>`) (on top of `18dc980`)
- **Passing Commands**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 12 files, 123 tests passed in 6.27s), `npm run build` (0 warnings; `folio-reader@0.30.0`, lazy `dist/assets/CloudBrowserView-BJFnTDSC.js` `18.84 kB`, lazy `dist/assets/SettingsView-DaNl1aQj.js` `25.79 kB`, main entry `dist/assets/index-BPXOKa8U.js` `189.36 kB` / `53.38 kB` gzip, `parser.worker-CkMn7U9y.js` `9.70 kB`, 143 modules, `PWA v2.0.0` `dist/sw.js` precaching 39 entries / `703.97 KiB`)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified desktop & mobile Recent-First Library (`Book Cache: 31.8 MB`, tap-to-open rows with `Cached` green badge, Pin icon, `⋮` Context Menu with `Book Properties` / `Remove from cache` / `Remove from history`), bottom-bar `[Menu]` opening Library Side Drawer (`Open from file`, `Open from cloud`, `ZIP Filename Encoding`, `Cloud Connections` with `Books + Sync` & `Sync only` badges), and mobile Settings `touch-action: pan-y` (`scrollWidth === 375` / zero horizontal overflow).
  - **Mozilla Firefox** (`playwright-firefox`, `390x844`): 0 console errors; verified localized Russian (`ru`) mobile Library (`scrollWidth === 390`, slim `Кэш книг` bar, bottom-bar Menu opening Library Side Drawer with `Открыть с устройства`, `Открыть из облака`, and cloud connections).

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin **Phase 4.3b** — implement **Google Drive (`drive.appdata`)** dedicated lazy `SyncProvider` and wire it cleanly into `ConnectionStore` & `CloudConnectionsModal`.
