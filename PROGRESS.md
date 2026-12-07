# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.3a+ — adaptive cloud downloads
- **Active Task**: Adapt HTTP range sizes to actual throughput, including a fast-to-slow transition during a request.

## Active Work Plan (File-Level)

Goal: Sequential 64 KiB–16 MiB adaptive downloads with durable resume offsets.

- [x] `src/sync/adaptiveDownloadRange.ts`, `src/sync/resumableDownload.ts` — throughput policy, prefix checkpoint on slowdown, smaller network retries, keep 200 and fixed-range paths intact.
- [x] `src/sync/resumableDownload.test.ts` — cover acceleration, in-flight slowdown, retry and byte integrity with a simulated clock.
- [x] `AGENTS.md`, `package.json`, `package-lock.json` — document policy and bump to 0.35.0.
- [x] `PROGRESS.md` — record verification and next step.

Previous milestone: Open cloud entry actions without changing the layout of the entry.

- [x] `src/components/library/CloudBrowserView.tsx` — render file actions outside the row using the existing responsive book actions dialog styles.
- [x] `src/components/LibraryView.test.ts` — check the actions are outside the listing and can be dismissed.
- [x] `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — record the UI contract, patch version and verification.

Previous milestone: Keep `coverThumbnails` 100% consistent with book updates and history deletions, eliminate orphaned thumbnails and stale `objectURL`s in UI, and surface thumbnail storage usage in `SettingsView`.

- [x] `src/storage/db.ts`, `src/storage/coverThumbnails.ts`, `src/storage/cacheManager.ts` — centralize thumbnail change notifications (`putCoverThumbnail`, `deleteCoverThumbnail`, `deleteCoverThumbnailsBySourcePathKey`, `clearAppServiceData`), add `deleteCoverThumbnailForBook`, clean matching `sourcePathKey` on `removeFromHistory`, and extend `estimateAppServiceData()` + `StorageBreakdown` with `coverThumbnailsCount` and `coverThumbnailsBytes`
- [x] `src/parsers/localImportHelper.ts`, `src/sync/cloudBookLoader.ts`, `src/sync/syncEngine.ts` — overwrite or delete stale `coverThumbnails` (including orphaned `sourcePathKey` entries) on remote/upload/local book updates (even when the replacement removes its cover), and delete `coverThumbnails` on `removeBookFromHistory`, synced tombstone deletion, and `pruneOldHistoryEntries`
- [x] `src/components/LibraryView.tsx`, `src/components/reader/BookPropertiesModal.tsx`, `src/components/SettingsView.tsx`, `src/i18n/en.ts`, `src/i18n/ru.ts` — subscribe `LibraryView` (`BookCoverThumb`) and `BookPropertiesModal` to thumbnail update notifications so `objectURL`s are revoked/reloaded immediately, and render `Cover thumbnails: N (size)` / `Миниатюры обложек: N шт. (size)` in `SettingsView`
- [x] `src/storage/storage.test.ts`, `src/sync/cloudBookLoader.test.ts`, `src/sync/syncEngine.test.ts`, `src/components/SettingsView.test.ts`, `src/components/LibraryView.test.ts`, `PROGRESS.md`, `package.json`, `package-lock.json` — add fast Vitest unit tests, run `npm test` & `npm run build`, and bump patch (`0.34.4`)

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

- **Last Commit**: `84c15df` (`0.34.5`); adaptive downloads verified in the `0.35.0` working tree.
- **Adaptive downloads (`0.35.0`)**: `npm test` (163 passed), `npm run typecheck`, `npm run build` (startup 220.92 kB / 61.71 kB gzip). Edge and Firefox both wrote a 24 MiB fixture through real OPFS with simulated body transfer timings: reached 16 MiB, checkpointed at byte 5,767,168 during slowdown, requested 145,636 bytes next and produced byte-identical output. This is a correctness check, not a live network benchmark.
- **File actions verification (`0.34.5`)**: `npm run typecheck`, `npm test` (156 tests), `npm run build` (startup bundle within budget). Playwright with a mock WebDAV listing in Edge and Firefox at widths 320, 390 and 1280 px: opening `⋮` left the long ZIP filename row dimensions unchanged; both action buttons stacked vertically within the viewport.
- **Prior milestone (`0.34.4`)**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 17 files, 156 tests passed in 8.29s), `npm run build` (0 warnings; `folio-reader@0.34.4`, lazy `dist/assets/SettingsView-wuOFp3Rd.js` `26.10 kB`, lazy `dist/assets/LibraryView-CkHA6o_P.js` `45.03 kB`, main entry `dist/assets/index-psoGQbZT.js` `220.92 kB` / `61.71 kB` gzip, 151 modules, `PWA v2.0.0` `dist/sw.js` precaching 45 entries / `943.38 KiB`)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified desktop & mobile Recent-First Library (`Book Cache: 31.8 MB`, tap-to-open rows with `Cached` green badge, Pin icon, `⋮` Context Menu with `Book Properties` / `Remove from cache` / `Remove from history`), bottom-bar `[Menu]` opening Library Side Drawer (`Open from file`, `Open from cloud`, `ZIP Filename Encoding`, `Cloud Connections` with `Books + Sync` & `Sync only` badges), and mobile Settings `touch-action: pan-y` (`scrollWidth === 375` / zero horizontal overflow).
  - **Mozilla Firefox** (`playwright-firefox`, `390x844`): 0 console errors; verified localized Russian (`ru`) mobile Library (`scrollWidth === 390`, slim `Кэш книг` bar, bottom-bar Menu opening Library Side Drawer with `Открыть с устройства`, `Открыть из облака`, and cloud connections).

## Known Issues & Exact Next Step

- **Known Issues**: None.
- **Exact Next Step**: Begin **Phase 4.3b** — implement **Google Drive (`drive.appdata`)** dedicated lazy `SyncProvider` and wire it cleanly into `ConnectionStore` & `CloudConnectionsModal`.
