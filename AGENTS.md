# AGENTS.md — Cloud-Synced Offline-First PWA E-Book Reader

This document is the authoritative architectural and implementation specification for building a serverless, offline-first Progressive Web App (PWA) e-book reader hosted on **GitHub Pages** or any static HTTPS web server.

## 1. Project Vision & Non-Negotiable Constraints

* **Zero Backend / Relocatable Static Hosting**:

  * The application MUST run entirely client-side as a static site with zero backend, proxy, or server-side routing rules.

  * **Path-Agnostic Build**: The compiled `dist/` bundle MUST work identically when placed at **any URL path** (e.g., `/`, `/reader/`, `/<repo-name>/` on GitHub Pages, or a subpath on a local NAS nginx HTTPS server) without rebuilding.

  * Enforce this via Vite `base: './'`, **hash-based routing** (`#/…`), relative asset/icon/worker URLs, relative PWA manifest paths (`start_url: "./"`, `scope: "./"`), and runtime-computed OAuth `redirectUri` (`new URL('./', window.location.href).href`, stripped of query/hash). The only per-host setup required is registering the deployment URL in the cloud provider's OAuth Redirect URI list.

* **PWA & Offline-First**:

  * Installable on mobile devices (Android Chrome/Edge and Firefox for Android) with a valid Web App Manifest and Service Worker.

  * Caches the entire application shell for full offline launch.

  * Caches opened and user-pinned books, custom fonts, and background textures locally in **OPFS (Origin Private File System)** and **IndexedDB**.

* **Cross-Browser Compatibility**: Must work reliably in **Chromium-based browsers** (Chrome, Edge, Brave) and **Mozilla Firefox** (mobile & desktop). Avoid Chromium-only APIs without a standard fallback (e.g., do not depend on the File System Access API `showDirectoryPicker` or Battery Status API).

* **Low-End Hardware Performance Target**:

  * Must run smoothly on older mobile CPUs (**ARM Cortex-A73 and Cortex-A53**, 2–3 GB RAM).

  * Heavy work (archive extraction, FB2/EPUB parsing, catalog indexing, gzip compression) is allowed during book opening or manual sync, **always inside Web Workers**.

  * **Steady-state reading** (turning pages, scrolling, toggling chrome) MUST maintain 60 fps with minimal CPU, memory, and DOM size.

* **Large-File Resilience**:

  * Must cleanly open and read **100% of an 8+ MB pure-text FB2** without truncation or freezing.

  * Must cleanly open and read **275+ MB image-heavy EPUB** files without OOM crashes on mobile browsers.

## 2. Recommended Tech Stack

* **Build Tool & Code Splitting**: Vite (`base: './'`) + TypeScript (strict mode). Use dynamic `import()` code-splitting for secondary views/modals (e.g., Settings, cloud browser, connection dialogs), future cloud providers, and additional book/archive parsers so the initial startup chunk stays small and fast on Cortex-A53 and below Vite's 500 kB warning limit (with `vite-plugin-pwa` precaching all generated JS/CSS chunks). Run `npm run build:analyze` to generate a gitignored `dist/stats.html` treemap (`ANALYZE=true`) and check the `scripts/check-bundle-budget.mjs` report (`index-*.js` startup budget: `<= 300 kB` raw / `<= 100 kB` gzip).

* **UI Framework**: **Preact** (tiny \~4 KB runtime, fast reconciliation on Cortex-A53) with **CSS Custom Properties** for all theming, typography, and layout tokens so future deep customization never hits framework limitations.

* **PWA**: `vite-plugin-pwa` (Workbox `generateSW` or `injectManifest`) configured with relative paths for relocatable subpath hosting.

* **Local Storage**:

  * **OPFS** (`navigator.storage.getDirectory()`) for raw binary book files (streamed directly from network without holding 275 MB in JS heap).

  * **IndexedDB** (`idb` wrapper) for parsed book chapters, TOC, footnotes, cover blobs, catalog cache, progress index, and sync queue.

* **Compression & Archives**:

  * Native `CompressionStream('gzip')` / `DecompressionStream('gzip')` for sync JSON files (supported in Chrome and Firefox).

  * `@zip.js/zip.js` (random-access ZIP reading directly over OPFS `File`/`Blob` handles) or `fflate` for `.zip`, `.fb2.zip`, and `.epub`.

  * **Lazy-loaded WASM** (`7z-wasm` or `libarchive.js`) loaded **strictly on demand** when opening `.7z` or `.rar` archives.

* **FB2 Parsing**: Streaming SAX XML parser (e.g., `saxes`) inside a Web Worker — **never** `DOMParser` on the full FB2 file.

* **Testing & Verification**: Vitest (unit/parser/anchor tests via timeout watchdog) + Playwright (E2E & visual verification in both Chromium/Edge and Firefox).

## 3. Cloud Storage, Multi-Source Library & Sync Architecture

### 3.1 Decoupled Interfaces: `BookSourceProvider` (Multi-Source) vs. `SyncProvider` (Sync Backend)

Separate **where books are stored** from **where reading progress & settings are synchronized** (`src/storage/`):

* **`BookSourceProvider` (0, 1, or MANY active simultaneously)**:

  * Users can open books from **multiple sources at once** — local device files (drag-and-drop / file picker / cached), Dropbox, WebDAV/NAS, and future cloud providers.

  * Each configured cloud book source has a unique `sourceId` (e.g., `dropbox:main`, `webdav:nas-books`) and its own browsable directory tree.

* **`SyncProvider` (at most 1 active at a time)**:

  * Stores **only** compact sync metadata (`progress-index.json.gz`, `settings.json`, plus optional small custom fonts/backgrounds). Directory listings are cached **locally only** in IndexedDB `dirCache` (keyed by `(accountId, normalizedPath)`).

  * Decoupling allows using providers with strict file-access restrictions (such as **Google Drive `drive.appdata`** hidden App Data folder, which requires **no** CASA security audit) purely for state synchronization while opening books from local files, Dropbox, or WebDAV.

  * Full-featured cloud adapters (such as **Dropbox** or **WebDAV**) can implement **both** `BookSourceProvider` and `SyncProvider`.

```
export interface CloudFileEntry {
  id: string;
  name: string;
  relativePath: string; // Normalized POSIX path from source root, e.g. "BOOKS/fanfics/SWvsWH40K.epub"
  isFolder: boolean;
  size: number;
  mtime: number;        // Unix timestamp (ms)
  eTag?: string;        // Provider version/change tag (rev / eTag / cTag)
  providerHash?: string; // Optional provider-computed content hash (e.g. Dropbox content_hash)
}

export interface BookSourceProvider {
  readonly sourceId: string;
  readonly providerType: string; // e.g. 'dropbox' | 'webdav' | 'local'
  readonly displayName: string;
  readonly canWrite?: boolean;

  isAuthenticated(): Promise<boolean>;
  authenticate(): Promise<void>;
  logout(): Promise<void>;

  listDirectory(relativePath: string): Promise<CloudFileEntry[]>;
  searchFiles?(query: string, basePath?: string): Promise<CloudFileEntry[]>;
  getFileMeta(relativePath: string): Promise<CloudFileEntry | null>;
  downloadFileStream(relativePath: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  createFolder?(parentPath: string, folderName: string): Promise<void>;
  uploadFile?(parentPath: string, file: File, onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal): Promise<void>;
  renameEntry?(entryPath: string, newName: string, isFolder: boolean): Promise<void>;
  deleteEntry?(entryPath: string, isFolder: boolean): Promise<void>;
}

export interface SyncProvider {
  readonly providerType: string; // e.g. 'dropbox' | 'gdrive-appdata' | 'webdav'
  readonly displayName: string;

  isAuthenticated(): Promise<boolean>;
  authenticate(): Promise<void>;
  logout(): Promise<void>;

  readSyncFile(relativePath: string): Promise<Uint8Array | null>;
  readVersionedSyncFile?(path: string): Promise<{ data: Uint8Array | null; version: string | null }>;
  writeVersionedSyncFile?(path: string, data: Uint8Array, expectedVersion: string | null, contentType?: string): Promise<void>;
  writeSyncFile(relativePath: string, data: Uint8Array, contentType?: string): Promise<void>;
  deleteSyncFile(relativePath: string): Promise<void>;
}



```

### 3.2 Phase 4 Primary Provider: Dropbox (Book Source + Sync Backend) & Planned Adapters

* **First Concrete Cloud Provider — Dropbox**:

  * Implement **Dropbox** first so any user can connect cloud storage out of the box without self-hosting WebDAV or needing a credit card.

  * **Authentication**: Pure client-side **OAuth 2.0 Authorization Code Flow with PKCE** (`token_access_type=offline` for persistent refresh tokens so users are not repeatedly asked to re-authenticate; zero backend, no `client_secret`).

  * Compute `redirectUri` dynamically at runtime (`new URL('./', window.location.href).href`, stripped of query/hash) so the same build works on `localhost`, a local NAS HTTPS subpath, and GitHub Pages without rebuilding.

  * Store a configurable public Dropbox `appKey` (allow users to override it in Settings; document free Dropbox App Console setup — App Folder or Full Dropbox + SPA Redirect URIs — in `README.md`).

  * Implement both `BookSourceProvider` (listing via `/2/files/list_folder` + `/continue`, native search via `/2/files/search_v2` + `/continue_v2`, metadata via `/2/files/get_metadata`, streaming download via `/2/files/download`) and `SyncProvider` (reading/writing sync files under `/.cloudreader/`).

  * Directory listings are cached **locally only** per `(accountId, normalizedPath)` in IndexedDB `dirCache` with stale-while-revalidate refresh, `NOT_FOUND` (404) prefix eviction, and full purge on account removal (keeps read-only shares clean).

* **Planned Subsequent Providers** (keep interfaces cleanly compatible; implement after Dropbox is verified):

  * **WebDAV (Self-Hosted NAS / Nextcloud)** — `BookSourceProvider` + `SyncProvider` (`src/storage/webdav/WebDavProvider.ts`, lazy-loaded into `cloud-webdav-*.js` on demand; `PROPFIND`, `GET` streaming, `PUT`, `MKCOL` only for collections absent from the parent `PROPFIND Depth: 1` listing (405 kept as a race fallback), `MOVE`, `DELETE`, `HEAD`, optional `readOnly` share mode + `nginx` CORS docs in `README.md` including `MOVE`, `Destination, Overwrite`).

  * **Google Drive (`drive.appdata`)** — dedicated `SyncProvider` (non-restricted hidden app data folder, free for unlimited public users without CASA verification, ideal for syncing progress across local/multi-source books).

  * **Microsoft OneDrive Personal** — lazy Microsoft Graph book source and opt-in sync backend. Use MSAL redirect + PKCE (`consumers`, runtime SPA redirect URI), and public `VITE_ONEDRIVE_CLIENT_ID`. New connections default to writable `approot/Books` and request only delegated `Files.ReadWrite.AppFolder`; lazily create the dedicated book tree separately from sync. Connection display names are editable for every provider (add + edit forms); Dropbox app keys and the OneDrive client ID are hidden by default behind the synced `showCloudAppKeys` setting, and saving a changed OneDrive client ID re-authorizes under the new app registration. In app mode a configured subfolder of `Books` (or `Books/...`) selects the provisioned Books folder itself rather than nesting `Books/Books`; the app-mode subfolder field is hidden (fixed Books root, previously stored subpaths still honored). New Dropbox connections preset the subfolder to `Books` (the shipped Dropbox app token is App Folder-only, so no drive-root mode is offered; the field stays editable — clearing it restores app-root + cloud-config auto-apply for custom Full Dropbox apps). Book uploads use a single Graph PUT up to its 250 MB limit and resumable upload sessions (10 MiB aligned fragments, retry + `nextExpectedRanges` resync, session recreation on expiry) above it; new-file upload sessions are opened by item ID after creating the target file empty via the parent's children POST (session creation addressed by file-name path returns 400 `invalidRequest` on personal drives in every tested form: `items/{parentId}:/{name}:` and `root:/{path}:`, with `'fail'` or `'rename'`), and uploads are create-first with conflict-to-replace fallback instead of an existence probe. Existing connections without a saved root keep drive mode. Drive mode adds `Files.Read` by default, or `Files.ReadWrite` after opt-in, for browsing or managing books in the selected tree. Changing the settings requests additional consent before committing an expansion and never moves books. Sync always uses the app folder. Retry Graph HTTP `401` once with a forced token refresh and log only safe diagnostics. Signed file transfers never send the Graph bearer token; if a path lookup omits the download annotation, resolve it by item ID. First migration uses Graph `conflictBehavior=fail` to create the history file without overwriting an existing file. The adapter does not advertise atomic history replacement; concurrent updates can overwrite each other. Native search and extended metadata catalog are not supported.

  * **Future**: **S3-Compatible** (Backblaze B2 / Cloudflare R2 / MinIO), **pCloud** (OAuth Token Flow), and **Yandex Disk**.

### 3.3 Sync Data Schema & 3-Tier Book Identity Matching

All sync files live in the active `SyncProvider` (e.g., `/.cloudreader/` in Dropbox/WebDAV or root of Google Drive `appDataFolder`):

| File Path | Format | Purpose & Update Policy | 
| ----- | ----- | ----- | 
| `progress-index.json.gz` | Gzipped JSON | Single unified reading history + full state archive of **all previously opened books** sorted newest-first by `t` (unlimited length, including optional unsupported-format progress stubs; UI renders incrementally in batches of 40 via `IntersectionObserver`), plus optional `tombstones?: Record<string, number>` mapping `bookId -> deletedAt` (UTC ms) for multi-device "Remove from history" propagation. Each entry stores `{ bookId, contentHash, pathSuffix, fileName, sourceUri?, sourceId?, providerHashes?, format?, title?, author?, p, t, stateUpdatedAt?, anchor?, bookmarks?, bookmarkTombstones?, perBookOverrides? }` (with canonical `sourceUri` `<accountOrLabel>@<providerType>:/<relativePath>` or `<providerType>:/<relativePath>`, optional `providerHashes` like Dropbox `content_hash`, structural `ReadingAnchor`, bookmarks, and per-book overrides). Serves Recent Books, cloud folder `%` preview, and full position restoration in **1 request**. |
| `settings.json` | JSON | Synced reader preferences only (themes, typography, tap zones, `charsPerPage`, language override, `showCloudAppKeys` visibility toggle — NEVER Device-Local Settings, raw binary assets, or the app keys/client IDs themselves). |
| `assets-manifest.json` & `assets/<id>` | JSON + Binary files | Delta-synchronized custom fonts (`.ttf`/`.otf`/`.woff2`) and background textures (`.jpg`/`.png`/`.webp`) up to **10 MB** per asset (`{ id, kind, name, mimeType, size, sha256, updatedAt, deleted? }` in `assets-manifest.json`, raw binary under `assets/<id>`). Merged by newer `updatedAt` with SHA-256 skip for unchanged binaries, `deleted: true` tombstone propagation, and isolated per-asset error handling so individual failures never break progress/settings sync. | 
| `cloud-config.json` | JSON | Per-cloud account configuration (`/.cloudreader/cloud-config.json` in Dropbox App Folder with legacy `/cloud-config.json` read fallback; `<syncFolder>/cloud-config.json` inside the unified sync directory in WebDAV, with legacy `.folio-reader/cloud-config.json` read fallback & migration): `{ schemaVersion: 1, booksSubfolder, metadataCatalog: { enabled, lastIndexedAt?, indexedCount? }, updatedAt }`. Dropbox probes existence via `list_folder` before downloading and lists the configured books root before falling back to lazy `create_folder_v2` on `path/not_found` so existing Dropbox setups incur zero `409` console errors. Auto-applied when adding a connection with an empty books subfolder (and at most once per account open/switch in `CloudBrowserView`, never emitting redundant connection store updates when unchanged); updating the subfolder only updates the local pointer + `cloud-config.json` (silently skipping read-only errors) and never moves/renames server folders. |
| `catalogs/metadata-<sourceKey>.json.gz` | Gzipped JSON | **Optional opt-in** per-source deep metadata index (`metadataCatalogEnabled` off by default, never auto-scanned in background) isolated per `(providerType, accountIdOrUrl, normalizedBooksSubfolder)` inside the unified sync directory (with legacy `metadata-catalog.json.gz` fallback & migration) storing `[{ path, size, lastModified, etagOrRev?, format, title, authors, series?, seriesIndex?, language?, indexedAt }]` mirrored locally per source ID in IndexedDB `syncCache`. Auto-synced across devices at most once per account open via `lastIndexedAt`/`eTag` checks; read-only book sources (`canWrite === false` or HTTP `403`/`405`) automatically fall back to reading/writing `catalogs/metadata-<sourceKey>.json.gz` via the active `SyncProvider` (or save locally in IndexedDB with a localized notice if none is active); built manually via incremental diff (`planMetadataCatalogScan`) + traffic confirmation warning (`new/modified` count & MB vs. skipped count) using header-only HTTP `Range` extraction and cancelable progress preserving partial scans. | 

* **3-Tier Book Identity & Progress Matching (`src/sync/bookIdentity.ts`)**:
  Because the same book can be opened from different sources (e.g., local file on PC, Dropbox on phone, WebDAV on tablet) or replaced with a newer edition containing added chapters, match a book to an existing `bookId` in `progress-index.json.gz` using this strict priority order:

  1. **Priority 1 — Exact `contentHash` Match**:

     * Compute a fast **content fingerprint** inside the Worker on open/import: for files ≤ 256 KB, full `SHA-256`; for larger files (including 275+ MB EPUBs), `SHA-256(fileSize + first 64 KB + middle 64 KB + last 64 KB)` so hashing finishes in milliseconds on Cortex-A53.

     * If `contentHash` matches an entry in `progress-index.json.gz`, it is guaranteed to be the exact same book file. This match is re-resolved even when the book already carries a pathHash-derived `syncBookId` assigned before its hash was known (the newest same-hash entry wins and the loser entry is dropped locally); the Recent list additionally dedupes rows by `contentHash`, showing the most recently opened source's icon.

  2. **Priority 2 — Path Suffix + Filename Match** (with optional metadata verification):

     * Normalize paths to lowercase POSIX segments and extract trailing segments (e.g., `books/fanfics/swvswh40k.epub`, or `folder/archive.zip::inner.fb2` for multi-book archives).

     * Match by longest common trailing path suffix (`>= 2` segments including filename). If `title`/`author` metadata is available on both sides, use it to confirm/rank candidates and prevent false positives.

     * When matched on a newly updated book edition (different `contentHash`), preserve the same `bookId`, update the stored `contentHash` to the new file's hash, and re-resolve `ReadingAnchor`.

  3. **Priority 3 — Filename Match (+ Metadata Confirmation)**:

     * Match normalized `fileName` (e.g., `swvswh40k.epub`). When `title` and/or `author` metadata is available, require or strongly prioritize metadata agreement to avoid colliding generic filenames (like `book.fb2`).

  * **Cloud Directory Preview (Before Download)**: When browsing a remote folder where `contentHash` is not yet known, match entries against `progress-index.json.gz` using **provider `providerHash` (if available, e.g. Dropbox `content_hash`) → Priority 2 (`pathSuffix`, stripping any `<account>@<provider>:/` `sourceUri` prefix) → Priority 3 (`fileName`)** so reading `%` and last-read date display immediately for all previously opened books without downloading them.

### 3.4 Sync Engine, 3-Way Conflict Resolution & Remote Update Detection

* **Periodic & Event-Driven Sync & Per-Backend Baselines**:

  * Sync dirty book state + `progress-index.json.gz` periodically while reading (e.g., every 60s when dirty, on `visibilitychange` / page hide, and on book close).

  * If offline or network fails, **silently no-op** and keep the pending change flagged dirty in IndexedDB; flush automatically once connectivity returns.

  * Tapping/clicking the **status bar** triggers an immediate manual sync and updates the displayed last-sync timestamp.

  * Scope sync baselines (`SyncBackendBaseline` in IndexedDB `syncCache`: `entries`, `tombstones`, `lastSyncAt`, `settingsUpdatedAt`) **per sync backend ID** rather than globally. Disabling sync, switching backends, or removing the active sync account NEVER silently wipes local `progressIndex` or settings (removing an account deletes only that removed account's stored baseline and falls back cleanly to Local-only). Syncing with an unbaselined backend performs a safe union merge (apply the handoff rules below to shared entries; only explicit tombstones delete history) instead of treating missing remote entries as deletions.

  * Switching the **Active Sync Backend** in `CloudConnectionsModal` uses a state-aware transition flow (no standalone Push button): Cloud → Local-only switches immediately preserving local `progressIndex` with a toast; switching to Cloud B probes B first (aborting with `CloudStorageError` toast on failure), pulls immediately without dialog if local `progressIndex` is empty, offers **Upload local history & settings to cloud** vs. **Start with empty cloud history** (+ Cancel) when local is non-empty and B is empty, and offers **Merge histories** / **Use local (overwrite cloud)** / **Use cloud (replace local)** (+ Cancel) when both have data.

* **Device handoff** (`resolveStateConflict`): Compare each position (percent and structural anchor) with the backend baseline, or use the session timestamp when no baseline entry exists. If only one side moved, take that position, including an intentional rewind. If both moved and their editions do not have conflicting content hashes, take the furthest percent. Otherwise use the newer reading-state timestamp (`stateUpdatedAt`, falling back to `t` for legacy entries). Adopt the winning anchor without a prompt. Keep recency (`t`) separate: merely opening a book must not reset its position.

  * Merge bookmarks independently of position: union by stable ID, retaining the newest `createdAt` for duplicates. Per-entry `bookmarkTombstones` map bookmark IDs to deletion times; retain the latest deletion for each ID and suppress that ID even if it reappears on an offline device. An absent bookmark is not a deletion. These IDs are never reused; removing a bookmark does not delete the book.

  * **Conditional history writes (CAS)**: Read the current `progress-index.json.gz` bytes and version together, including when merging into a newly selected backend. Dropbox uses its revision for updates and create-only mode for absent files. WebDAV requires a strong, quoted `ETag` exposed on GET; send it unchanged in `If-Match`, or send `If-None-Match: *` when the file was absent. Never downgrade a missing validator to an unconditional update. On a version conflict, re-read and re-merge (at most three attempts). Acknowledge only successfully synchronized state; edits made during an upload remain pending. Providers without the optional versioned methods cannot guarantee atomic writes.

* **Tombstone-Based Multi-Device History Deletion**:

  * Triggering **"Remove from history"** records `tombstones[bookId] = Date.now()` inside `progress-index.json.gz` (and IndexedDB `syncCache`) and removes the book from local cache and `progress-index.json.gz` entries without touching the user's actual cloud book binary.

  * During sync merges, if `tombstones[bookId]` exists and a remote or local entry's `lastOpenedAt` / `updatedAt` is `<= tombstones[bookId]` (older than deletion), deletion propagates cleanly and the book is NEVER resurrected from stale devices.

  * If a book is **re-opened** later (`newOpenedAt > tombstones[bookId]`), `tombstones[bookId]` is automatically deleted so the book cleanly re-enters synced history across all devices.

* **Detecting Updated Book Files in Cloud**:

  * Pass `cache: 'no-store'` on WebDAV `PROPFIND`, `HEAD`, and `GET` reads (when `init?.cache` is unset) so browser HTTP caches never mask replaced files on the server.

  * Store `{ sourceId, relativePath, remoteEtag, remoteRev, remoteSize, remoteMtime, remoteLastModified }` alongside every cloud-cached book entry in IndexedDB (`BookMetadata`).

  * When opening a cloud-cached book (from `LibraryView` Recent or `CloudBrowserView`):

    1. Open immediately from local cache (< 200 ms, offline-first) when offline or unauthenticated. When online, run a quick bounded metadata probe (`getFileMeta(relativePath)` with short timeout, falling back cleanly to the cached copy offline/on network error) and compare `eTag`/`rev`/`size`/`mtime`/`lastModified`.

    2. If `eTag`, `rev`, `size`, or `mtime` changed, download the updated file to OPFS, re-parse in the Web Worker, **re-resolve the saved structural `ReadingAnchor`** & reading `%` (`recalculateBookStateAfterReplace`) into the updated `fileSize`/`chapterWeights`, update `contentHash`/`progressIndex`, and show a localized refresh toast.

  * A parse failure is not a network failure. If a replacement from a download, upload, background refresh or local import is unreadable, report the parse error and discard the invalid payload and derived cache. Do not silently open stale content, create history for a failed first open, or erase existing identity, percent, anchor, bookmarks or deletion records. Restore saved state when the corrected file is opened.

  * When uploading/overwriting a supported cloud book via `CloudBrowserView` `uploadFile`, parse the `File` in the background worker to re-resolve any matching cached book or `progressIndex` reading anchor (via chapter ID/index + fuzzy block/offset) and recalculate `globalPercent` (leaving the saved anchor untouched if the chapter is absent), and extract/cache lossy WebP/JPEG cover thumbnails (`coverThumbnails`, linked via `bookId` and `sourcePathKey`) for both replaced and newly uploaded books without re-downloading.

## 4. Book Formats, Archives & Large-File Pipeline

### 4.1 Extensible Format & Archive Support

* Design a `BookFormatParser` registry (`src/parsers/registry.ts`). Phase 1 implements **FB2** and **EPUB**.

* **Thin Worker Dispatcher & Per-Format Lazy Chunks**: Keep `src/workers/parser.worker.ts` as a thin message/orchestration dispatcher and dynamically `import()` every format parser (`./fb2Parser`, `./epubParser`, plus upcoming Phase 5 `.txt`, `.docx`, `.rtf`, `.doc`, `.7z`/`.rar` handlers) and archive library (`./zipArchive` / `@zip.js/zip.js`) on demand inside `ingestService.ts` / `registry.ts`. With Vite `worker.format: 'es'`, each format and parser dependency emits its own lazy chunk precached by Workbox rather than inflating `parser.worker-*.js`.

* **Archive Handling**:

  * `.zip` and `.fb2.zip`: Handled via `@zip.js/zip.js` (random-access over `Blob`/OPFS).

  * **ZIP Filename Encoding**: Support automatic encoding detection + manual override setting (`Auto`, `UTF-8`, `CP866`, `Windows-1251`) to properly decode Cyrillic filenames in Russian `.fb2.zip` archives.

  * `.7z` and `.rar`: Handled via a **lazy-loaded WASM module** (`7z-wasm` or `libarchive.js`) imported dynamically only when a user opens a `.7z` or `.rar` file.

  * **Single vs. Multi-Book Archives**:

    * If an archive contains **1** supported book file → open that book directly, storing the outer archive container size (`rawBlob.size`) in `BookMetadata.fileSize` and `progressIndex` for consistent display against OS and cloud listings.

    * If an archive contains **2+** supported book files → open the archive as a virtual directory in the file browser so the user can choose which book to read.

### 4.2 Normalized Intermediate Representation (IR) & Streaming Ingestion

To guarantee fast reading on Cortex-A53 and prevent truncation/OOM on huge books:

* **Download Streaming & Chunked Resumable Downloads**: Stream cloud downloads directly to OPFS (`FileSystemWritableFileStream`) without buffering large files in the JS heap. For files with a known size greater than 256 KiB, `downloadCloudFileResumable` (`src/sync/resumableDownload.ts`) requests one HTTP range at a time, starting at 64 KiB. Size the next range for 4 seconds of response body transfer at the measured throughput, capped at 4× the previous range and 16 MiB overall. Shrink the next range on transport failure; on prolonged slowdown during a `206` response, write the received prefix to `downloads/<safeKey>.part` and checkpoint it in IndexedDB `partialDownloads` before requesting a smaller range from the first unwritten byte. Keep version checkpoints (`etag`, `rev`, `lastModified`, `totalSize`), stream a `200` full response from byte `0` rather than appending it, and restart from byte `0` on `416` or version change. Preserve the three backoff retries (1, 2, and 4 seconds), interrupted `.part` files, the CloudBrowserView resume badge, and the 7-day automatic purge.

* **Large FB2 (8+ MB pure text) Streaming Pipeline**:

  * Run a fault-tolerant streaming SAX XML parser (`saxes` with malformed-XML recovery) inside a dedicated **Parser Web Worker**.

  * Extract metadata (`<title-info>`: title, authors, language, year, sequence/series, genres, annotation, cover ref).

  * Emit each `<section>` (chapter) as lightweight sanitized HTML/IR blocks and write chapters incrementally into IndexedDB (`chapters` store keyed by `[bookKey, chapterIndex]`).

  * Extract `<body name="notes">` footnotes into a separate `footnotes` IndexedDB store keyed by `[bookKey, noteId]`.

  * Stream-decode `<binary>` Base64 images directly into `Blob`s stored in an `assets` store (never keep decoded images in memory during parsing).

  * Compute per-chapter character counts and cumulative offsets for accurate progress bars and TOC page estimates.

* **Large EPUB (275+ MB with images) Lazy Pipeline**:

  * Keep the raw `.epub` in OPFS.

  * Use random-access ZIP reading (`@zip.js/zip.js`) to extract **only** `META-INF/container.xml`, `content.opf` (metadata + manifest + spine), and NCX/NAV Table of Contents on initial open.

  * On an IndexedDB chapter miss, extract and sanitize spine XHTML and its referenced images in the parser worker, not on the UI thread. Share one in-flight request per edition and chapter. Prefetch at most one adjacent chapter at a time; rapid navigation replaces the waiting prefetch target.

  * Extract cover image blob for local cache display.

* **Automatic Re-parse on Parser Upgrades**: Store `PARSER_VERSION` with every cached book entry in IndexedDB; if `cached.parserVersion !== PARSER_VERSION` and the raw file exists in OPFS, automatically re-parse in the Worker on open while preserving the user's saved `ReadingAnchor`.

### 4.3 Local Cache Quota, Pinning & LRU Eviction

* **Storage Quota UI**: Use `navigator.storage.estimate()` to display used vs. available browser cache space in the library/settings UI. Call `navigator.storage.persist()` on first book cache to reduce OS eviction risk.

* **Forced Caching ("Cache Offline" / Pin)**:

  * Each book row in the catalog/file browser displays cache status (cloud-only / cached / pinned offline) and an action button to explicitly download & cache the book.

* **LRU Eviction**:

  * Update `lastOpenedAt` and `isPinned` atomically on existing cache records; a late touch or pin must never recreate an evicted book. Multiple entries can own the same OPFS archive: eviction, cache removal and history deletion (including synced tombstones) release the raw file only after its last owner is removed.

  * Enforce a configurable soft cache limit (e.g., Auto / 500 MB / 1 GB / 2 GB) and handle `QuotaExceededError` gracefully.

  * Evict the **oldest opened unpinned book first** (releasing its OPFS ownership and removing its IndexedDB chapters, footnotes, and assets, while retaining lightweight sync progress metadata). Only evict pinned books as a last resort with a clear warning.

* **Cover Display Rule**: Persist compact lossy cover thumbnails (`coverThumbnails` IndexedDB store, max `160×240` px, `image/webp` q=0.78 or `image/jpeg` q=0.80 fallback — never PNG, never inside `progress-index.json.gz`) keyed by canonical `bookId` whenever a book is opened/parsed. Thumbnails survive book-file LRU eviction (`removeBookFromCache` / `evictBook`) so evicted history rows and matched `CloudBrowserView` items still show covers without re-downloading remote files; delete thumbnails only on permanent **"Remove from history"** or app-data reset. Never download uncached remote cloud files just to fetch covers (future Tauri local directory browsing will lazily extract and cache thumbnails locally for all local filesystem books).

## 5. Resilient Reading Position Anchoring

Reading position MUST survive book updates (e.g., new chapters appended to the end or inserted). Store a composite `ReadingAnchor` inside each book's entry in `progress-index.json.gz`:

```
export interface ReadingAnchor {
  chapterId: string;       // EPUB spine href/idref, or FB2 section id / normalized heading hash
  chapterIndex: number;    // Numeric fallback index
  blockIndex: number;      // Paragraph/block element index within chapter
  charOffset: number;      // Character offset inside the block
  contextBefore: string;   // Up to 20 chars immediately before anchor
  contextAfter: string;    // Up to 20 chars immediately after anchor
  globalPercent: number;   // 0.00 - 100.00 for quick display
  updatedAt: number;       // UTC ms timestamp
}



```

**Resolution order when opening a book**:

1. Match `chapterId` (exact match in spine/sections). If not found, fall back to `chapterIndex` clamped to valid bounds.

2. Locate `blockIndex` + `charOffset`.

3. Verify `contextBefore`/`contextAfter` matches the surrounding text; if the chapter was edited and text shifted, run a fast local fuzzy search within that chapter for `contextBefore + contextAfter` to snap to the exact sentence.

## 6. Reader Engine, Interaction & UI Specification

### 6.1 Three Reading Modes

1. **Paginated Mode (1 page = 1 screen, zero vertical scroll)**:

   * Renders only the active chapter in normal flow inside a viewport-sized overflow-hidden frame with measured stage size guarded against expanded-viewport blowups (only sizes beyond twice the physical screen are clamped, so a browser-expanded viewport from a full-page screenshot cannot stretch pages taller than the screen, while lagging `screen` reports during Firefox fullscreen transitions cannot truncate the page). Reading position is a single pixel scroll offset snapped to line tops (paginated mode is snapped scrolling, like scroll modes); page numbers are derived screenfuls for display/progress only. Page turns advance one screenful snapped to a line, the prev turn is the exact inverse of the next, the last page is a regular screenful (partial, empty below) and the following turn crosses chapters; returning across a boundary lands on the canonical last page (the deterministic snap sequence from chapter start), so back-and-forth at unchanged size is identity. The viewport height snaps down to a line bottom so no partial line peeks at the edge. Stage height/width changes (fullscreen/chrome) re-anchor the first visible line exactly. The previous CSS multi-column pagination (breaks tied to chapter start) was replaced because anchor-at-top after a resize necessarily yielded partial pages that persisted through subsequent turns.

   * **Page-turn animations**: Configurable (`Slide`, `Fade`, `Page Flip / Cover` — AlReader-style GPU-composited cover/shadow page turn using `transform`, `opacity`, and `box-shadow` — and `None / Instant`).

   * Strictly zero vertical scrollbar or half-clipped bottom lines.

2. **Chapter Scroll Mode**:

   * Standard vertical scroll for the active chapter with clean Prev/Next chapter navigation at the top/bottom of each chapter.

3. **Continuous Book Scroll Mode**:

   * Seamless vertical scrolling across the entire book using **chapter virtualization** (only active chapter ± 1 neighbor mounted in DOM; unmounted chapters replaced with height-estimated spacers).

### 6.2 Invisible 9-Zone Tap Grid (Mobile)

* On touch/mobile viewports (Paginated and Scroll modes), divide the **visible reading text container** (`viewportEl.getBoundingClientRect()`) into an **invisible 3×3 grid** (never show grid lines during reading).

* **Event Priority**: Tapping a footnote link (`a[data-footnote]`), internal link, UI button, or active text selection MUST take precedence over tap zones.

* Every zone is independently configurable in Settings. Default mapping:

  * **Top-Left**: Previous Page | **Top-Center**: Back / Navigation History | **Top-Right**: Next Page

  * **Middle-Left**: Previous Page | **Middle-Center**: Toggle Fullscreen / UI Chrome | **Middle-Right**: Next Page

  * **Bottom-Left**: Previous Page | **Bottom-Center**: Toggle Fullscreen / UI Chrome | **Bottom-Right**: Next Page

* Also support optional horizontal swipe for page turns and long-press (\~400ms stationary hold) for text selection. Rapid taps/double-taps disable accidental text selection on touch viewports (`user-select: none`) until a long-press unlocks selection cleanly, and desktop Paginated left/right 30% click-turn zones suppress double-click word selection (`detail >= 2`) while allowing drag selection. **Pinch-to-zoom font scaling** is **disabled in the Web PWA build** (due to conflicts with native browser/accessibility zoom in mobile Firefox, iOS Safari, and Chrome; font size remains adjustable via Settings / Quick Settings) and is reserved for the future Tauri v2 Android build (Section 11).

### 6.3 Footnotes

* **Inline Marker**: Displayed directly next to the word as a smaller, raised superscript link (e.g., `^[8]`), styled in link blue (`var(--color-link)`). Clicking/tapping always opens the Footnote Overlay.

* **Bottom-of-Page Footnote Preview (Paginated Mode ONLY)**:

  * When a page contains footnote markers, render a compact 2–3 line footnote preview area at the bottom of that page (separated by a thin rule) showing the start of the page's footnote(s).

  * In Chapter Scroll and Continuous Scroll modes, **do not** render bottom-of-page footnote previews — only the inline superscript link is shown.

* **Footnote Overlay**:

  * Displays full footnote text, scrollable if long, with its own **length/scroll progress counter** (e.g., `1/3` or scroll `%`) and a **Close (`×`)** button.

  * **Mobile**: Fullscreen overlay.

  * **Desktop**: Centered/floating modal dialog over the book text, closable via `×`, backdrop click, or `Esc`.

### 6.4 Reader Chrome, Navigation & Tools

Inspired by classic AlReader ergonomics on mobile, redesigned cleanly for desktop:

* **Startup Resume**: On app launch without an explicit route hash, if a recently opened cached book exists in IndexedDB, open it directly in the Reader view with **fullscreen OFF** so navigation/controls are immediately visible; otherwise open the Library view.

* **Unified Full-Width Bottom Control Bar Across All Views**: Navigation stays pinned to the bottom edge in Library, Reader, and Settings so controls never jump between top and bottom, spanning the full viewport width (`width: 100%`) while leaving text column width independent:

  * **Library & Settings Bar**: **Left**: Tab buttons (`Library`, `Reader` enabled when a book is cached/open, `Settings`) with inline SVG icons (supports horizontal touch swipe to switch views). **Right**: **Theme** switcher and adaptive **Language** switcher (with upward popover menu when `> 2` locales are registered).

  * **Reader Bottom Control Bar** (pinned flush to the very bottom edge across Scroll & Paginated modes in the exact same vertical position and height as Library & Settings; hidden in fullscreen):

    * **Content-Attached Bars Above Control Bar**: The full-width **Chapter-Tick Progress Bar** (optionally kept visible in fullscreen) and **Bottom Status Bar** (`%`, virtual page count, Book Title • Author, **Last Sync Time / Sync Status**, clock) sit directly beneath the reading text, above the bottom control bar.

    * **Left**: **`[Library]`**, **`[Menu]`** (middle slot aligned with the `Reader` tab in Library/Settings, opens the Side Drawer), **`[Settings]`**, and optional Back-in-history button.

    * **Right**: On Desktop, OR on mobile/touch when tap zones are disabled or none are mapped to `toggleFullscreen`: **`[Fullscreen] [Theme] [TOC] [Search] [Bookmark]`**. On mobile/touch when tap zones are enabled and at least one zone toggles fullscreen, hide Fullscreen (`[Theme] [TOC] [Search] [Bookmark]`).

  * Displays crisp inline SVG icons + centered text labels inside uniform fixed-width buttons (`width: 136px` via `.bar-icon-btn:has(.bottom-bar-label)`, keeping Slot 1–3 horizontal positions identical across Library, Reader, and Settings) on wide desktop viewports (`> 1220px`), collapsing cleanly to uniform square **icons only** at `@media (max-width: 1220px)`. Bottom-bar button height (`--bottom-bar-btn-size: clamp(30px, 9.4vw, 40px)`), icon size (`--bottom-bar-icon-size: clamp(15px, 4.6vw, 20px)`), and gaps (`clamp(2px, 1vw, 8px)`) are identical across Library, Reader, and Settings so up to 8 buttons fit cleanly without wrapping or overflowing down to `320px`. In mobile Scroll modes, smoothly retracts downward (`transform: translateY(+offsetPx)`) on scroll down and reveals on scroll up while keeping `window` scrolling intact.

* **Compact Chapter Header (Reader)**: Right-aligned subtle line above book text showing chapter progress and title, e.g., `[7/16] Chapter 423`.

* **Side Drawer (Secondary Reader Tools)**: Opens from the bottom-bar Menu button and provides strictly non-duplicated icon-equipped reader controls (without duplicating bottom-bar Library, Settings, Fullscreen, Theme, TOC, Search, or status-bar/progress-bar Jump to % / Page controls): Book Properties, Reading Mode, Animation (`min-width: 0; flex: 1` with short label so `<select>` text fits without clipping), Language switcher, Prev/Next Chapter, and Font Size (`A-` / `A+`).

* **Table of Contents (TOC)**:

  * Hierarchical tree with **Expand All / Collapse All** controls. Preserve EPUB TOC fragments through sanitization. In all three reading modes, resolve the decoded fragment within the target spine chapter after it renders, then show its page or scroll to the element. A missing fragment falls back to that chapter’s start.

  * Highlights/underlines the current chapter; displays chapter length (pages) and start `%` / page number.

* **In-Book Search**:

  * Search input with option "Search from beginning of book" vs. current position; displays match list with snippets and supports Next/Prev match jumping.

* **Jump to Percent / Page**:

  * Quick dialog with numeric `%` input, numeric page input, and range slider.

* **Book Properties**:

  * Displays large readable cover (if cached, clickable for fullscreen lightbox), title, authors, language, year, series & volume number, genres, annotation, and file path/size/cache status.

* **Library / File Browser (Recent-First + Library Side Drawer)**:

  * **Main Screen (Recent History & Quick Sources Strip)**: Defaults directly to the **Recent Books** list with reading `%` and last-read date (matched from `progress-index.json.gz`), headed by a compact, horizontally scrollable **Quick Sources Strip** (`Open from <Source>` pill chips per enabled `BookSourceProvider` plus `"Open from device"` at the end). Supports drag-and-drop of local files on desktop.

  * Render Recent in batches of 40 without waiting for quota or cache-size scans. Ignore superseded refresh results. Only the latest open or lookup may navigate or change the busy/error UI; cancel, route changes and unmount invalidate late metadata probes, downloads and imports.

  * **Compact Top Cache Bar**: A slim single-line bar at the top showing current **Book Cache** size (book payloads only, excluding service data) + a **Clear** button (clears unpinned book cache after confirmation).

  * **Clean Book Row Interactions**:
    * Clicking/tapping anywhere on a book row opens the book directly (no separate "Open" text button). For uncached books without a connected cloud source binding (local-origin, AlReader-imported, or removed cloud account): opens **"Book not cached"** (**Open from device** / **Open from cloud** with `Looking for: <book>` hint banner in `CloudBrowserView`) when `>= 1` `BookSourceProvider` is connected, or opens the local file picker directly when none are connected.
    * Shows cover thumbnail (from persistent `coverThumbnails` cache even after book-file cache eviction, falling back to full cached `assets` or format badge), `Title` / `Author`, format/size/date, reading `%`, and a compact status indicator: a **green "Cached" badge** if stored locally, or the **source provider icon** (e.g., Dropbox / WebDAV) if cloud-only.
    * Compact **Pin icon button** (lights up when pinned offline; replaces text "Pin" button).
    * **Context Menu** (triggered by **long-press** on mobile, or right-click / subtle `⋮` button on desktop):
      1. **Book Properties** (large cover + metadata + annotation).
      2. **Remove from cache** (deletes local cached book file/parsed chapters to free space, preserving reading history & progress).
      3. **Remove from history** (deletes local cache AND removes the book from reading history/recent list; never deletes the remote cloud file).

  * **Library Side Drawer** (same slide-out drawer pattern as Reader):
    * Cloud entry actions (`⋮`) open in a separate compact dialog with the selected filename and vertically stacked Rename/Delete buttons. Opening it must not resize the row or tile.
    * **Open from file** (local file picker in Web PWA; in future Tauri local mode, opens the built-in directory browser for the configured local library folder).
    * **Open from cloud** (if 1 cloud `BookSourceProvider` is connected → opens `CloudBrowserView` directly; if 2+ are connected → shows source picker first, or open a specific source directly from the Quick Sources Strip; syncs subfolder path with browser history via `#/cloud/<sourceId>?path=...` + `popstate` so the top-left `←` button and mobile OS Back gesture step up one parent folder when nested and return to Recent books only at root, with dynamic *"Up to parent folder"* / *"Back to Recent books"* labels; shows `"Updated"` badge when remote `eTag`/`rev`/`size`/`mtime` differs from the local cached copy; SWR local per-path IndexedDB caching, writable file management (`Upload` + drag-and-drop with immediate cached book refresh on overwrite, `New folder`, per-item `⋮` `Rename` / `Delete` confirmation with local directory cache & catalog eviction/pruning when `canWrite === true`), non-blocking **Web Worker search & sort** (`0ms` local/metadata worker dispatch, `250ms` remote searchFiles/BFS debounce, monotonic `requestId` cancellation, `60`-item `IntersectionObserver` incremental rendering), strict separation between default `entry.name` search and opt-in **"By metadata"** catalog search across `title`/`authors`/`series`, matched `coverThumbnails` cover art, responsive default view mode `details` on desktop `>= 768px` / `list` on mobile `< 768px`, all 7 Explorer view modes `xlarge`/`large`/`medium`/`small` + single-column `list` + `details` + `tiles`, Latin-first natural sorting, and persisted `foldersFirst` toggle).
    * **Cloud Connections Management**: add/remove/edit cloud providers via `+ Add connection` (auto-applying `cloud-config.json` when books subfolder is left empty), enable opt-in **Extended metadata catalog & search** + manual scan button with traffic confirmation dialog and cancelable progress, switch the active **Sync Backend** (`SyncProvider`) through the state-aware probe + migration/overwrite dialog (or non-destructive Local-only fallback), and clearly label capabilities: **"Books + Sync"** (e.g., Dropbox, WebDAV) vs. **"Sync only"** (e.g., Google Drive `appDataFolder`).
    * **ZIP Filename Encoding** setting (`Auto` / `UTF-8` / `CP866` / `Windows-1251`) lives inside this drawer.

### 6.5 Themes, Custom Cloud Resources & Typography

* **3-State Theme Selector**: `Light` / `Dark` / `Auto` (tracks OS `prefers-color-scheme`).

* **Independent Light & Dark Profiles**: Users MUST be able to customize Light and Dark profiles **separately** (text color, background color, link/footnote color, status bar colors, and background image). Switching to `Auto` toggles between the user's configured Light and Dark profiles.

* **Built-In Presets**: Day (white/warm paper), Sepia, Night (dark gray), and **AMOLED Pure Black (`#000000` background)**.

* **Custom Cloud Assets & Delta Sync**:

  * Users can select `.ttf`/`.otf`/`.woff2` font files and `.jpg`/`.png`/`.webp` background textures; cache locally in IndexedDB `customAssets` (tracking `id`, `size`, `sha256`, `updatedAt`, and `deleted` tombstones) and register fonts via `FontFace` API / backgrounds via Object URLs (plain sfnt fonts with `maxp.maxZones = 0` are patched to 1 in a copy at registration to silence Firefox's `Bad maxZones` warning; WOFF/WOFF2 are left untouched).

  * A `.font.zip` is a single font asset containing four root-level faces (`regular`, `bold`, `italic`, `bold-italic` with a supported font extension). Register them under the package basename as one family with explicit 400/700 and normal/italic descriptors; preserve standalone font imports.

  * Synchronized across devices via `assets-manifest.json` + binary payloads under `assets/<id>` (`SyncProvider`) with a **10 MB per-asset sync cap** (larger files stay local-only with a non-blocking localized note), immediate live application after download without reload, tombstone deletion propagation, and backend migration support.

* **Typography & Layout Settings** (all wired to CSS custom properties):

  * Separate font settings for **Body Text**, **Headings**, and **Status Bar & Footnotes** (font family, size, weight/bold, italic, letter spacing, line height).

  * All three font sizes are device-local, with separate profiles below 768 px and at 768 px or wider. Defaults (body / heading / status & footnotes): 18 / 22 / 12 px on narrow screens and 18 / 23 / 12 px on wide screens. TypeScript resolves the active sizes for sliders, quick controls and CSS tokens: desktop ranges 12–56 / 14–64 / 10–32 px; mobile uses the same minimums and respective maximums of `clamp(24, floor(width / 11), 36)`, `min(40, floor(effective body size × 1.3))`, and `clamp(18, floor(width / 14), 26)`. Resizing never overwrites preferences. CSS only renders the resolved sizes and heading-level proportions; keep compact, non-justified mobile headings and retain centered FB2 titles. Seed both profiles with any locally stored legacy body/notes sizes, and the desktop profile only with a legacy heading size. Ignore legacy cloud sizes; other font styling still syncs.

  * Margins, first-line paragraph indent, text alignment (justify/left), CSS hyphenation (`hyphens: auto` with book language `lang` attribute), synced `charsPerPage` (default `1024`), Screen Wake Lock toggle (Web Wake Lock API with graceful fallback).

### 6.6 Desktop vs. Mobile Responsive Design & Safe Area Insets

* **Safe Area Protection (`viewport-fit=cover` + `env(safe-area-inset-*)`)**:

  * `index.html` enables `viewport-fit=cover` so `env(safe-area-inset-*)` reports real hardware insets across iOS Safari, Chrome iOS, Android, and standalone PWA mode.

  * Interactive chrome (the full-width Bottom Control Bar with flush background extension, Status Bar, Side Drawer, Modals, Footnote Overlay, Cover Lightbox, and Toast) ALWAYS applies `env(safe-area-inset-*, 0px)` padding directly so controls and close buttons are never clipped by notches, rounded corners, or the Home Indicator (resolving automatically to `0px` when the browser address bar already occupies the bottom edge).

  * The reader canvas (text, compact chapter header, footnote preview, and fullscreen progress bar) reads `--reader-safe-top`, `--reader-safe-bottom`, `--reader-safe-left`, and `--reader-safe-right` (defaulting to `env(safe-area-inset-*, 0px)`). A **Device-Local** setting `extendedReadingArea` (default `false`, never synced to cloud) allows overriding those `--reader-safe-*` variables to `0px` in **fullscreen reading mode** (`reader-shell-fullscreen.reader-shell-extended` / `main-content-fullscreen.main-content-extended`) for edge-to-edge reading under notches and rounded corners, while keeping interactive chrome protected whenever visible.

* **Mobile (`< 768px` / touch)**: Full-width text, fullscreen footnote overlay, 9-zone tap navigation, slide-out navigation drawer.

* **Desktop (`>= 768px`)**:

  * Configurable **reader max text column width** (slider up to viewport width + Auto `min(760px, 65vw)` mode, strictly constraining the reading text frame while bottom control & status bars span full viewport width).

  * Wide **Library & Settings** container (`max-width: min(1440px, 94vw)`) with a 2-column book card grid in Library and 2 independent balanced vertical flex columns in Settings (Left: General + Typography; Right: Theme Profiles + Device-Local + Custom Assets + Reader/Tap Zones) on wide desktop screens (`>= 1024px`), collapsing to 1 column on narrow screens.

  * Floating modals for footnotes, search, TOC, jump-to, and book properties (or side-panel TOC).

  * Full keyboard controls: `ArrowRight` / `Space` / `PageDown` (next page), `ArrowLeft` / `PageUp` (prev page), `ArrowDown` / `ArrowUp` (one line down/up in paginated mode; native scrolling in scroll modes), `Esc` (close active modal/overlay or exit fullscreen), `Ctrl/Cmd+F` (in-book search), `T` (TOC), `F` (fullscreen), `S` (manual sync). Desktop wheel stays page paging; `Alt`+wheel scrolls by whole lines in paginated mode, and a vertical touch drag anywhere except interactive targets/selection line-scrolls on mobile (stationary long-press still activates text selection).

## 7. Internationalization (i18n)

* Build with a clean key-based i18n module (`src/i18n/`) from the very start — **no hardcoded user-facing strings** in components.

* **Default Language**: English (`en`).

* **Second Bundled Language**: Russian (`ru`), 100% translated from day one.

* **Language Setting**: `Auto` (follows `navigator.language`) / `English` / `Русский`, persisted in settings and synced.

* **Adaptive Language Switcher**:

  * When `locales.length <= 2` (currently `en` + `ru`), clicking the language button cycles directly (`Auto → EN → RU`).

  * When `locales.length > 2` (as more languages are added), clicking opens a compact dropdown/popover menu listing `Auto` and all registered languages.

## 8. Implementation Roadmap (Phased Execution)

Execute in clear, verifiable phases rather than building everything at once:

1. **Phase 1 — App Shell, Local Storage & Streaming Parsers**:

   * Scaffold Vite (`base: './'`) + TypeScript + Preact + `vite-plugin-pwa` + Vitest + Playwright.

   * Implement OPFS file store + IndexedDB schema + LRU cache manager + `navigator.storage.estimate()` indicator.

   * Implement Web Worker streaming FB2 parser (`saxes`), random-access EPUB parser (`@zip.js/zip.js`), ZIP codepage handling (`Auto`/`CP866`/`Windows-1251`/`UTF-8`), and a local drag-and-drop / dev test-folder loader so the reader can be tested immediately without cloud auth.

2. **Phase 2 — Reader Engine, Navigation & Ergonomics**:

   * Implement all 3 reading modes (Paginated with Slide/Fade/Page Flip/None animation, Chapter Scroll, Virtualized Continuous Scroll).

   * Implement structural `ReadingAnchor`, invisible 9-zone tap grid, footnotes (inline blue superscript + paginated bottom preview + responsive overlay), chapter-tick progress bar, status bar, TOC, in-book search, jump-to dialog, and book properties.

3. **Phase 3 — Theming, Custom Assets & i18n**:

   * Implement 3-state theme mode (`Light`/`Dark`/`Auto`), independent Light & Dark customizable profiles, AMOLED preset, custom font & background loading, full typography controls, desktop max-width & keyboard shortcuts, and `en`/`ru` i18n.

4. **Phase 4 — Multi-Source Cloud Storage (`BookSourceProvider` + `SyncProvider`), Dropbox, 3-Tier Book Matching & Library Redesign**:

   * **4.1 Interfaces, 3-Tier Identity & Dropbox Adapter**: Implement decoupled `BookSourceProvider` (multi-source) and `SyncProvider` (single sync backend), 3-tier book identity matcher (`src/sync/bookIdentity.ts` with Vitest tests), and the **Dropbox** adapter (PKCE + refresh tokens, Books + Sync).

   * **4.2 Sync Engine & Library Redesign**: Implement manual per-source `catalog-<sourceId>.json.gz`, unified single-file `progress-index.json.gz` (inline `anchor`, `bookmarks`, `perBookOverrides`, history, `%`, tombstones), `settings.json`, offline-safe 3-way sync, background remote update detection, and the redesigned **Recent-first Library + Library Side Drawer** (slim cache bar, tap-to-open rows, pin icon, long-press context menu, cloud connection manager with capability badges, and ZIP encoding inside drawer).

   * **4.3 (Follow-Up Providers)**: Add **Google Drive (`drive.appdata`)** as a dedicated `SyncProvider` ("Sync only") and **WebDAV (NAS/Nextcloud)** as `BookSourceProvider` + `SyncProvider` (with `nginx` CORS docs in `README.md`).

5. **Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing**:

   * Add lazy-loaded WASM archive extractor for `.7z`/`.rar` with single-book vs. virtual-folder logic.

   * Run full performance, memory, and cross-browser verification on large synthetic and real test books.

## 9. Agent Self-Verification & Browser Testing Protocol

When developing and verifying UI/behavior in **Antigravity**, use **Playwright MCP** (or Playwright CLI tests) to inspect the live rendered application across engines and viewports:

* **MCP Browser Configuration**:

  * Test in **Mozilla Firefox** (`npx @playwright/mcp@latest --browser=firefox`) AND **Chromium / Microsoft Edge** (`npx @playwright/mcp@latest --browser=msedge` or built-in Chrome DevTools MCP).

* **Mandatory Verification Checklist After Each Phase**:

  1. **Zero Console/Runtime Errors**: Verify no uncaught exceptions or failed asset loads in both Firefox and Chromium.

  2. **Viewport Checks**: Inspect rendered screenshots and DOM at both **Mobile (`390×844`)** and **Desktop (`1280×800`)** viewports.

  3. **Pagination Integrity**: In Paginated mode, assert zero vertical overflow (`scrollHeight <= clientHeight`) and verify page turns advance cleanly without clipped lines.

  4. **Footnotes & Tap Zones**: Verify tapping a blue superscript footnote opens the overlay without triggering the underlying tap zone; verify `Esc` closes the overlay on desktop; verify bottom footnote preview appears *only* in Paginated mode.

  5. **Large-File Stress Test**: Include a `scripts/generate-test-books.mjs` script that generates a synthetic **8+ MB multi-chapter FB2** and a **large multi-chapter EPUB** into `test-books/` (gitignored), and support dropping user-provided real books (e.g., 8 MB FB2, 275 MB EPUB) into `test-books/` for local dev testing. Verify 100% of chapters parse and render without tab freeze. The `__dev-test-books/` endpoint and the Library drawer picker are gated by the compile-time `__DEV_TEST_BOOKS__` flag and must stay out of production builds so deployed releases never request `manifest.json`.

  6. **Offline PWA Check**: Verify Service Worker registration and successful reload under Playwright offline mode (`context.setOffline(true)`).

  7. **i18n Check**: Switch between `en` and `ru` and verify all visible labels update with zero untranslated keys.

## 10. Git Workflow, Checkpoints & Session Continuity (`PROGRESS.md`)

Because multi-phase builds may span multiple agent sessions (e.g., network disconnects or token limits), follow these mandatory continuity and rollback rules:

* **Session Startup Protocol**: At the start of every session, BEFORE writing any code:

  1. Read `PROGRESS.md` (create it if it does not exist yet).

  2. Run `git status` and `git log -n 5 --oneline` to inspect the last known-good checkpoint and any uncommitted changes.

  3. Resume strictly from the next unfinished item in `PROGRESS.md`.

* **`PROGRESS.md` Live Working Checkpoint (Mid-Task Resumption)**:

  * Maintain `PROGRESS.md` in the repository root not just as a post-commit summary, but as a **live execution log** so an interrupted session (disconnect / token limit) can continue directly on top of uncommitted edits without rolling back completed work.

  * **Before starting any multi-file edit**, write an **Active Work Plan** into `PROGRESS.md` listing:

    * The exact goal of the current subtask.

    * Each specific file to create/modify and the intended change (`[ ]` pending, `[/]` editing, `[x]` done).

  * **During execution**, update those file/sub-step markers incrementally as each logical piece is finished.

  * On session resume, if `git status` shows uncommitted changes, cross-reference `git diff --stat` with `PROGRESS.md`'s **Active Work Plan** and finish the remaining unchecked files instead of discarding work.

  * Keep the top-level sections intact: **Current Phase & Active Task**, **Active Work Plan (File-Level)**, **Phase Checklist**, **Last Verified State**, and **Known Issues & Exact Next Step**.

* **Atomic Git Checkpoints & Rollback Discipline**:

  * Keep `.gitignore` updated so `node_modules/`, `dist/`, `test-books/`, `.env*`, and Playwright reports are never committed.

  * **Commit after every verified milestone** (e.g., after scaffold, after FB2 parser passes tests, after EPUB parser passes tests, after Paginated mode passes Playwright checks) using clear Conventional Commits (`feat(parser): streaming saxes FB2 worker`, `feat(reader): 9-zone tap grid and footnotes`).

  * **Mandatory Regression Tests for Every Bug Fix**: Whenever fixing a bug (e.g., malformed FB2 parsing, missing TOC entries, anchor drift on mode switch, pagination overflow), ALWAYS add a minimal, fast **Vitest unit/regression test** that reproduces the exact bug and passes after the fix. Run fast unit tests first during iteration and reserve heavy Playwright MCP browser runs for final phase/feature verification to avoid wasting tokens.
  * **No Absolute Sleeps in Tests**: Never wait for asynchronous state (IndexedDB loads, renders, network mocks, timers owned by product code) with a fixed `setTimeout` sleep when the expected condition can be polled instead — use `vi.waitFor(() => expect(...).toBe(...), { timeout: 5000, interval: 10 })` around the actual assertion. Fixed delays are allowed only where elapsed time itself is the subject (long-press/cooldown/rapid-tap windows, deliberate race interleavings, or proving an absence after the relevant load marker has appeared).

  * **Never commit broken code**: only commit after `npm run typecheck`, `npm run build`, and relevant tests pass.

  * **Mandatory Test Runner Watchdog**: ALWAYS run unit tests via `npm test` (or `node scripts/run-tests-with-timeout.mjs <args>`), **never** bare `vitest`, so synchronous infinite loops fail fast within 45s instead of hanging the agent session.

  * **Semantic Versioning (`MAJOR.MINOR.PATCH`)**: Maintain the application version in `package.json` (synced with top-level `package-lock.json`) using `MAJOR.MINOR.PATCH` and bump it **in the same commit** for every shipped behavioral/visual change:

    * **`MAJOR`**: stays `0` until the first stable `1.0.0` release; after `1.0.0`, increment ONLY on breaking changes (e.g., breaking backward compatibility with older synced history or config files).

    * **`MINOR`**: increment and reset `PATCH` to `0` whenever adding **new functionality** (`feat:` commits, e.g. `0.2.11` → `0.3.0`).

    * **`PATCH`**: increment on **bug fixes, UI polish, and performance/behavior fixes** (`fix:`, `perf:`, `style:`, `refactor:` commits affecting shipped app behavior, e.g. `0.2.11` → `0.2.12`).

    * **No bump** on docs-only, test-only, standalone tooling, or repo-chore commits (`docs:`, `test:`, `chore:`, `ci:`) that do not change shipped app behavior.

  * **Keep `AGENTS.md` Synchronized**: Whenever UI layout, navigation, sync protocol, or core architecture changes, update the corresponding sections of `AGENTS.md` in the same commit so it remains the single source of truth.

  * If a complex refactor breaks the build or tests and cannot be resolved quickly, roll back cleanly to the last working commit (`git checkout -- .` or `git reset --hard HEAD`) instead of piling up speculative fixes.

## 11. Future Tauri v2 Native Compatibility, CI/CD & Migration Tooling

Start and complete the initial implementation as a **web PWA** (Phases 1–5). Design the codebase from day one so wrapping the same Vite + Preact frontend in **Tauri v2** (Desktop + Android) in a future **Phase 6** requires zero UI rewrites:

* **Platform Abstraction Layer (`src/platform/`)**:

  * Never call OPFS, WASM archive extractors, or cloud `fetch()` directly from UI components. Route all platform-sensitive capabilities through clean TypeScript interfaces selected at runtime (`isTauri()`):

    * `BookSourceProvider` & `SyncProvider`: Web uses CORS-compatible cloud OAuth adapters (Dropbox, Google Drive `appDataFolder`, CORS-enabled WebDAV); Tauri can add native Rust HTTP adapters (Nextcloud/WebDAV, Yandex Disk, Google Drive, SMB without CORS) **and** a **Local Filesystem Book Source**.

    * `LocalFileStore`: Web uses OPFS + IndexedDB; Tauri swaps in direct native filesystem storage (bypassing browser storage quotas for 275+ MB EPUBs).

    * `HeavyComputeAdapter`: Isolate the heaviest workloads — archive extraction (`.zip`, `.7z`, `.rar`), gzip compression, SHA-256 hashing, and optionally streaming FB2/EPUB parsing — behind async interfaces so Web runs them in Web Workers (JS/WASM) while Tauri can offload them to **native Rust commands (`invoke`)** for maximum speed and minimal RAM on Cortex-A53/A73 phones.

    * **Shared Rust Core Crate (Native + `wasm32`)**: When implementing Tauri v2, extract heavy processing (FB2/EPUB streaming parsing, archive extraction, catalog indexing, and full-text search) into a single shared Rust core crate: compiled natively for Tauri Desktop/Android builds and compiled to `wasm32` (`wasm-bindgen` in Web Workers) for the Web PWA so both targets share one parser and indexing codebase.

    * **Touch Gestures (`isTauri()`)**: Pinch-to-zoom font scaling is disabled in the Web PWA solely because mobile browsers (Firefox, iOS Safari, Chrome) intercept two-finger pinch for native/accessibility page zoom. Re-enable pinch-to-zoom font scaling in the Tauri v2 Android build (gated via `isTauri()`), where native WebView pinch-zoom can be disabled cleanly.

    * **Hardware Volume Button Page-Turning (Android)**: Mobile web browsers do not expose physical volume buttons to PWAs. In the future Tauri v2 Android build, intercept `KEYCODE_VOLUME_UP` (previous page) and `KEYCODE_VOLUME_DOWN` (next page) natively in Android `MainActivity` (`onKeyDown` / `dispatchKeyEvent` when the Reader is active and configured) and forward those events to the WebView reader engine.

* **Tauri Local-First Mode (Offline Reader + Optional Cloud Backup)**:

  * In Tauri builds (Android & Desktop), support operating as a traditional local e-book reader that opens books directly from local device folders without requiring a cloud library, with optional cloud backup/sync of reading progress (`progress-index.json.gz`, `settings.json`).

  * Keep the web PWA hosted on GitHub Pages fully functional as a universal zero-install client (with the subset of browser-compatible cloud providers).

* **Automated Release Builds (GitHub Actions)**:

  * Maintain GitHub Actions workflows for:

    * **GitHub Pages PWA deployment** (`dist/`).

    * **Tauri v2 Desktop releases** (Windows, Linux, macOS via `tauri-apps/tauri-action`).

    * **Tauri v2 Android releases** (`.apk`/`.aab` for `aarch64` and `armv7` built on `ubuntu-latest` runners using Android SDK/NDK + release signing keystore from GitHub Secrets; local Android SDK/NDK used during active development).

* **Future Post-Phase-4 Tooling: AlReader History Migration Script**:

  * **Do NOT implement until Phase 4 sync JSON schema is finalized.**

  * Build a standalone Node.js CLI utility (`scripts/import-alreader.mjs`) that takes an AlReader data directory (`alreader.db` / `catalogAR.db`, `favorAR.db`, `aliases.utf8.txt`, and `sync/` position files) plus a local folder of the user's books, maps each AlReader reading position to a normalized `ReadingAnchor` + 3-tier identity (`contentHash`, `pathSuffix`, `fileName`, `title`, `author`), and outputs ready-to-upload `progress-index.json.gz` with inline `anchor` and `bookmarks`.
