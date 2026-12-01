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

* **Build Tool**: Vite (`base: './'`) + TypeScript (strict mode).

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

* **Testing & Verification**: Vitest (unit/parser/anchor tests) + Playwright (E2E & visual verification in both Chromium/Edge and Firefox).

## 3. Cloud Storage Architecture

### 3.1 Pluggable `StorageProvider` Interface

All cloud operations MUST go through a provider-agnostic interface (`src/storage/StorageProvider.ts`) so additional providers (Google Drive, Dropbox, Yandex Disk, Nextcloud/WebDAV) can be added later without touching reader or sync logic.

```
export interface CloudFileEntry {
  id: string;
  name: string;
  relativePath: string; // Normalized POSIX path from library root, e.g. "SciFi/Dune.epub"
  isFolder: boolean;
  size: number;
  mtime: number;        // Unix timestamp (ms)
  eTag?: string;        // Provider version/change tag (eTag / cTag)
}

export interface StorageProvider {
  readonly id: string;
  readonly displayName: string;

  isAuthenticated(): Promise<boolean>;
  authenticate(): Promise<void>;
  logout(): Promise<void>;

  listDirectory(relativePath: string): Promise<CloudFileEntry[]>;
  getFileMeta(relativePath: string): Promise<CloudFileEntry | null>;
  downloadFileStream(relativePath: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  readBytes(relativePath: string): Promise<Uint8Array>;
  writeBytes(relativePath: string, data: Uint8Array, contentType?: string): Promise<CloudFileEntry>;
  deleteFile(relativePath: string): Promise<void>;
}



```

### 3.2 Phase 1 Provider: WebDAV (Self-Hosted NAS / Nextcloud)

* Implement **WebDAV** as the first concrete `StorageProvider` adapter (zero third-party OAuth registration, unlimited storage on user's own NAS/Nextcloud, works identically in both browser PWA with CORS enabled on nginx/reverse-proxy and future Tauri builds without CORS).

* **Connection & Auth**: User configures WebDAV Base URL (HTTPS), optional root subpath (e.g., `/books/`), and credentials (HTTP Basic Auth or Bearer token), stored locally in IndexedDB/localStorage (never logged).

* **Protocol Operations**:
  * `listDirectory`: `PROPFIND` (`Depth: 1`) parsing XML multistatus (`href`, `resourcetype`, `getcontentlength`, `getlastmodified`, `getetag`).
  * `getFileMeta`: `PROPFIND` (`Depth: 0`) or `HEAD` for `ETag`, `Content-Length`, and `Last-Modified`.
  * `downloadFileStream`: `GET` streaming `response.body` (`ReadableStream`) directly to OPFS.
  * `writeBytes`: `PUT` (auto-creating missing parent directories via `MKCOL` as needed).
  * `deleteFile`: `DELETE`.

* **CORS Documentation**: Include a ready-to-copy `nginx` CORS configuration snippet in `README.md` (allowing `OPTIONS`, `GET`, `HEAD`, `PUT`, `DELETE`, `PROPFIND`, `MKCOL` and headers `Authorization`, `Depth`, `Content-Type`, `If-None-Match`, exposing `ETag`, `Content-Length`, `Last-Modified`).

* **Planned Future `StorageProvider` Adapters** (do not implement in Phase 4, only keep the interface compatible): **Dropbox** (PKCE + App Folder), **S3-Compatible** (Backblaze B2 / Cloudflare R2 / MinIO), **Microsoft OneDrive** (MSAL PKCE), **pCloud** (OAuth Token Flow), **Google Drive**, and **Yandex Disk**.

### 3.3 Cloud Directory & Sync Data Schema

Keep all reader metadata inside a dedicated sync folder (default: `<libraryRoot>/.cloudreader/`):

| File Path | Format | Purpose & Update Policy | 
| ----- | ----- | ----- | 
| `catalog.json.gz` | Gzipped JSON | Full directory & book tree (relative path, size, `mtime`, `eTag`, archive flag, optional extracted title/author). **Generated only on manual "Refresh Catalog" button click** (prevents slow scans across 3,000–4,000+ files). | 
| `progress-index.json.gz` | Gzipped JSON | Flat map `{ [pathHash]: { p: number, t: number } }` (\~15–20 KB gzipped for 1,000 books). Downloaded on sync so the folder browser renders reading `%` and last-read date for **all previously opened books** in $O(1)$ time. | 
| `recent.json` | JSON | Ordered list of the latest 50–100 opened books (`pathHash`, `relativePath`, `title`, `author`, `percent`, `lastOpenedAt`). Loads the home/recent view in 1 request. | 
| `states/<pathHash>.json` | JSON | Detailed per-book state created **only for opened books**: structural reading anchor, bookmarks, per-book overrides, `updatedAt`. | 
| `settings.json` | JSON | Synced reader preferences (themes, typography, tap zones, language override). | 
| `fonts/` & `backgrounds/` | Binary files | Optional user-uploaded `.ttf`/`.otf`/`.woff2` fonts and `.jpg`/`.png`/`.webp` background textures loadable directly inside the app. | 

* **`pathHash` Keying Rule**: Compute `pathHash = sha256(normalizedRelativePath)` (lowercase hex, UTF-8). **Never** hash file contents: replacing a book with a newer edition (e.g., newly added chapters) at the same path MUST retain the same `pathHash` and reading progress.

  * For books inside multi-book archives, use the virtual path `folder/archive.zip::inner/book.fb2`.

### 3.4 Sync Engine, Offline Queue & Remote Update Detection

* **Periodic & Event-Driven Sync**:

  * Sync dirty book state + `progress-index.json.gz` + `recent.json` periodically while reading (e.g., every 60s when dirty, on `visibilitychange` / page hide, and on book close).

  * If offline or network fails, **silently no-op** and keep the pending change flagged dirty in IndexedDB; flush automatically once connectivity returns.

  * Tapping/clicking the **status bar** triggers an immediate manual sync and updates the displayed last-sync timestamp.

* **Conflict Resolution (3-Way Merge)**: Record `sessionBaseUpdatedAt` (the book's `updatedAt` timestamp when the reading session begins) and encapsulate merge decisions in `resolveStateConflict(sessionBaseUpdatedAt, localState, remoteState)` (`src/sync/conflictResolution.ts`):
  * If `remote.updatedAt <= sessionBaseUpdatedAt`: remote has no newer changes → local wins silently.
  * If `remote.updatedAt > sessionBaseUpdatedAt` and user has NOT moved locally (`local.updatedAt <= sessionBaseUpdatedAt`): remote wins silently → jump immediately to the remote position.
  * If `remote.updatedAt > sessionBaseUpdatedAt` and user HAS moved locally (`local.updatedAt > sessionBaseUpdatedAt`): true conflict → do NOT overwrite remote silently; present a non-blocking conflict banner/dialog comparing Remote vs. Local (% / chapter / timestamp) with **"Jump to cloud"** and **"Keep local"** actions.

* **Detecting Updated Book Files in Cloud**:

  * Store `{ remoteEtag, remoteSize, remoteMtime }` alongside every cached book entry in IndexedDB.

  * When opening a cached book:

    1. Open immediately from local cache (< 200 ms, offline-first).

    2. If online, run a non-blocking background `getFileMeta(relativePath)` check (or compare against the latest `catalog.json.gz`).

    3. If `eTag`, `size`, or `mtime` changed, download the updated file in the background to OPFS, re-parse in the Web Worker, **re-resolve the saved structural reading anchor** into the new version, update local cache metadata, and seamlessly refresh (with a subtle toast notification).

## 4. Book Formats, Archives & Large-File Pipeline

### 4.1 Extensible Format & Archive Support

* Design a `BookFormatParser` registry (`src/parsers/registry.ts`). Phase 1 implements **FB2** and **EPUB**.

* **Archive Handling**:

  * `.zip` and `.fb2.zip`: Handled via `@zip.js/zip.js` (random-access over `Blob`/OPFS).

  * **ZIP Filename Encoding**: Support automatic encoding detection + manual override setting (`Auto`, `UTF-8`, `CP866`, `Windows-1251`) to properly decode Cyrillic filenames in Russian `.fb2.zip` archives.

  * `.7z` and `.rar`: Handled via a **lazy-loaded WASM module** (`7z-wasm` or `libarchive.js`) imported dynamically only when a user opens a `.7z` or `.rar` file.

  * **Single vs. Multi-Book Archives**:

    * If an archive contains **1** supported book file → open that book directly.

    * If an archive contains **2+** supported book files → open the archive as a virtual directory in the file browser so the user can choose which book to read.

### 4.2 Normalized Intermediate Representation (IR) & Streaming Ingestion

To guarantee fast reading on Cortex-A53 and prevent truncation/OOM on huge books:

* **Download Streaming**: Stream cloud downloads via `ReadableStream` directly to an OPFS file handle (`FileSystemWritableFileStream`). Never buffer a 275 MB file in a single `ArrayBuffer`.

* **Large FB2 (8+ MB pure text) Streaming Pipeline**:

  * Run a streaming SAX XML parser (`saxes`) inside a dedicated **Parser Web Worker**.

  * Extract metadata (`<title-info>`: title, authors, language, year, sequence/series, genres, annotation, cover ref).

  * Emit each `<section>` (chapter) as lightweight sanitized HTML/IR blocks and write chapters incrementally into IndexedDB (`chapters` store keyed by `[pathHash, chapterIndex]`).

  * Extract `<body name="notes">` footnotes into a separate `footnotes` IndexedDB store keyed by `[pathHash, noteId]`.

  * Stream-decode `<binary>` Base64 images directly into `Blob`s stored in an `assets` store (never keep decoded images in memory during parsing).

  * Compute per-chapter character counts and cumulative offsets for accurate progress bars and TOC page estimates.

* **Large EPUB (275+ MB with images) Lazy Pipeline**:

  * Keep the raw `.epub` in OPFS.

  * Use random-access ZIP reading (`@zip.js/zip.js`) to extract **only** `META-INF/container.xml`, `content.opf` (metadata + manifest + spine), and NCX/NAV Table of Contents on initial open.

  * Extract and sanitize individual spine XHTML chapters and their referenced images **on demand** (current chapter + 1 adjacent prefetch), caching parsed chapters/blobs in IndexedDB/memory with bounded LRU size.

  * Extract cover image blob for local cache display.

### 4.3 Local Cache Quota, Pinning & LRU Eviction

* **Storage Quota UI**: Use `navigator.storage.estimate()` to display used vs. available browser cache space in the library/settings UI. Call `navigator.storage.persist()` on first book cache to reduce OS eviction risk.

* **Forced Caching ("Cache Offline" / Pin)**:

  * Each book row in the catalog/file browser displays cache status (cloud-only / cached / pinned offline) and an action button to explicitly download & cache the book.

* **LRU Eviction**:

  * Maintain `lastOpenedAt` and `isPinned` for every cached book.

  * Enforce a configurable soft cache limit (e.g., Auto / 500 MB / 1 GB / 2 GB) and handle `QuotaExceededError` gracefully.

  * Evict the **oldest opened unpinned book first** (removing its OPFS file, IndexedDB chapters, footnotes, and assets, while retaining lightweight sync progress metadata). Only evict pinned books as a last resort with a clear warning.

* **Cover Display Rule**: Render cover thumbnails in Recent and Catalog lists **only for books already cached locally on the device**. Never download uncached remote files just to fetch covers.

## 5. Resilient Reading Position Anchoring

Reading position MUST survive book updates (e.g., new chapters appended to the end or inserted). Store a composite `ReadingAnchor` in `states/<pathHash>.json`:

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

   * Renders only the active chapter, paginated into exact viewport-sized columns (`CSS multi-column` with `column-width` + `transform: translateX(...)` or measured viewport slices).

   * **Page-turn animations**: Configurable (`Slide`, `Fade`, `Page Flip / Cover` — AlReader-style GPU-composited cover/shadow page turn using `transform`, `opacity`, and `box-shadow` — and `None / Instant`).

   * Strictly zero vertical scrollbar or half-clipped bottom lines.

2. **Chapter Scroll Mode**:

   * Standard vertical scroll for the active chapter with clean Prev/Next chapter navigation at the top/bottom of each chapter.

3. **Continuous Book Scroll Mode**:

   * Seamless vertical scrolling across the entire book using **chapter virtualization** (only active chapter ± 1 neighbor mounted in DOM; unmounted chapters replaced with height-estimated spacers).

### 6.2 Invisible 9-Zone Tap Grid (Mobile Paginated Mode)

* In Paginated mode on touch/mobile viewports, divide the reading viewport into an **invisible 3×3 grid** (never show grid lines during reading).

* **Event Priority**: Tapping a footnote link (`a[data-footnote]`), internal link, or active text selection MUST take precedence over tap zones.

* Every zone is independently configurable in Settings. Default mapping:

  * **Top-Left**: Previous Page | **Top-Center**: Back / Navigation History | **Top-Right**: Next Page

  * **Middle-Left**: Previous Page | **Middle-Center**: Toggle Fullscreen / UI Chrome | **Middle-Right**: Next Page

  * **Bottom-Left**: Previous Page | **Bottom-Center**: Next Page | **Bottom-Right**: Next Page

* Also support optional horizontal swipe for page turns and long-press (~400ms stationary hold) for text selection. Rapid taps/double-taps disable accidental text selection on touch viewports (`user-select: none`) until a long-press unlocks selection cleanly, and desktop Paginated left/right 30% click-turn zones suppress double-click word selection (`detail >= 2`) while allowing drag selection. **Pinch-to-zoom font scaling** is **disabled in the Web PWA build** (due to conflicts with native browser/accessibility zoom in mobile Firefox, iOS Safari, and Chrome; font size remains adjustable via Settings / Quick Settings) and is reserved for the future Tauri v2 Android build (Section 11).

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

  * Displays crisp inline SVG icons + text labels on wide screens, collapsing cleanly to **icons only** at `@media (max-width: 640px)`. Bottom-bar button height (`--bottom-bar-btn-size: clamp(30px, 9.4vw, 40px)`), icon size (`--bottom-bar-icon-size: clamp(15px, 4.6vw, 20px)`), and gaps (`clamp(2px, 1vw, 8px)`) are identical across Library, Reader, and Settings so up to 8 buttons fit cleanly without wrapping or overflowing down to `320px`. In mobile Scroll modes, smoothly retracts downward (`transform: translateY(+offsetPx)`) on scroll down and reveals on scroll up while keeping `window` scrolling intact.

* **Compact Chapter Header (Reader)**: Right-aligned subtle line above book text showing chapter progress and title, e.g., `[7/16] Chapter 423`.

* **Side Drawer (Secondary Reader Tools)**: Opens from the bottom-bar Menu button and provides strictly non-duplicated icon-equipped reader controls (without duplicating bottom-bar Library, Settings, Fullscreen, Theme, TOC, Search, or status-bar/progress-bar Jump to % / Page controls): Book Properties, Reading Mode, Animation (`min-width: 0; flex: 1` with short label so `<select>` text fits without clipping), Language switcher, Prev/Next Chapter, and Font Size (`A-` / `A+`).

* **Table of Contents (TOC)**:

  * Hierarchical tree with **Expand All / Collapse All** controls.

  * Highlights/underlines the current chapter; displays chapter length (pages) and start `%` / page number.

* **In-Book Search**:

  * Search input with option "Search from beginning of book" vs. current position; displays match list with snippets and supports Next/Prev match jumping.

* **Jump to Percent / Page**:

  * Quick dialog with numeric `%` input, numeric page input, and range slider.

* **Book Properties**:

  * Displays cover (if cached), title, authors, language, year, series & volume number, genres, annotation, and file path/size/cache status.

* **Library / File Browser**:

  * Views: **Recent**, **Cloud Folders (Catalog)**, **Cached / Offline Books**.

  * Each book row shows: cover thumbnail (only if cached locally), filename, `Author • Title`, format + file size + file date, **reading `%` + last read date** (from `progress-index.json.gz` for all opened books), and a **Cache / Pin** button.

  * Header includes a manual **Refresh Catalog** button and a **Cache Quota** indicator.

### 6.5 Themes, Custom Cloud Resources & Typography

* **3-State Theme Selector**: `Light` / `Dark` / `Auto` (tracks OS `prefers-color-scheme`).

* **Independent Light & Dark Profiles**: Users MUST be able to customize Light and Dark profiles **separately** (text color, background color, link/footnote color, status bar colors, and background image). Switching to `Auto` toggles between the user's configured Light and Dark profiles.

* **Built-In Presets**: Day (white/warm paper), Sepia, Night (dark gray), and **AMOLED Pure Black (`#000000` background)**.

* **Custom Cloud Assets**:

  * Users can select `.ttf`/`.otf`/`.woff2` font files from their cloud drive; register them via `FontFace` API and cache them locally in IndexedDB/OPFS.

  * Users can select background texture images from their cloud drive; cache as `Blob` and apply to Light and/or Dark theme profiles.

* **Typography & Layout Settings** (all wired to CSS custom properties):

  * Separate font settings for **Body Text**, **Headings**, and **Status Bar & Footnotes** (font family, size, weight/bold, italic, letter spacing, line height).

  * Margins, first-line paragraph indent, text alignment (justify/left), CSS hyphenation (`hyphens: auto` with book language `lang` attribute), Screen Wake Lock toggle (Web Wake Lock API with graceful fallback).

### 6.6 Desktop vs. Mobile Responsive Design & Safe Area Insets

* **Safe Area Protection (`viewport-fit=cover` + `env(safe-area-inset-*)`)**:

  * `index.html` enables `viewport-fit=cover` so `env(safe-area-inset-*)` reports real hardware insets across iOS Safari, Chrome iOS, Android, and standalone PWA mode.

  * Interactive chrome (the full-width Bottom Control Bar with flush background extension, Status Bar, Side Drawer, Modals, Footnote Overlay, Cover Lightbox, Toast, and Sync Conflict Banner) ALWAYS applies `env(safe-area-inset-*, 0px)` padding directly so controls and close buttons are never clipped by notches, rounded corners, or the Home Indicator (resolving automatically to `0px` when the browser address bar already occupies the bottom edge).

  * The reader canvas (text, compact chapter header, footnote preview, and fullscreen progress bar) reads `--reader-safe-top`, `--reader-safe-bottom`, `--reader-safe-left`, and `--reader-safe-right` (defaulting to `env(safe-area-inset-*, 0px)`). A **Device-Local** setting `extendedReadingArea` (default `false`, never synced to cloud) allows overriding those `--reader-safe-*` variables to `0px` in **fullscreen reading mode** (`reader-shell-fullscreen.reader-shell-extended` / `main-content-fullscreen.main-content-extended`) for edge-to-edge reading under notches and rounded corners, while keeping interactive chrome protected whenever visible.

* **Mobile (`< 768px` / touch)**: Full-width text, fullscreen footnote overlay, 9-zone tap navigation, slide-out navigation drawer.

* **Desktop (`>= 768px`)**:

  * Configurable **reader max text column width** (slider up to viewport width + Auto `min(760px, 65vw)` mode, strictly constraining the reading text frame while bottom control & status bars span full viewport width).

  * Wide **Library & Settings** container (`max-width: min(1440px, 94vw)`) with a 2-column book card grid in Library and 2 independent balanced vertical flex columns in Settings (Left: General + Typography; Right: Theme Profiles + Device-Local + Custom Assets + Reader/Tap Zones) on wide desktop screens (`>= 1024px`), collapsing to 1 column on narrow screens.

  * Floating modals for footnotes, search, TOC, jump-to, and book properties (or side-panel TOC).

  * Full keyboard controls: `ArrowRight` / `Space` / `PageDown` (next page), `ArrowLeft` / `PageUp` (prev page), `Esc` (close active modal/overlay or exit fullscreen), `Ctrl/Cmd+F` (in-book search), `T` (TOC), `F` (fullscreen), `S` (manual sync).

## 7. Internationalization (i18n)

* Build with a clean key-based i18n module (`src/i18n/`) from the very start — **no hardcoded user-facing strings** in components.

* **Default Language**: English (`en`).

* **Second Bundled Language**: Russian (`ru`), 100% translated from day one.

* **Language Setting**: `Auto` (follows `navigator.language`) / `English` / `Русский`, persisted in settings and synced.

* **Top-Bar Adaptive Language Switcher**:
  * When `locales.length <= 2` (currently `en` + `ru`), clicking the top-bar language button cycles directly (`Auto → EN → RU`).
  * When `locales.length > 2` (as more languages are added), clicking opens a compact dropdown/popover menu listing `Auto` and all registered languages.

## 8. Implementation Roadmap (Phased Execution)

Execute in clear, verifiable phases rather than building everything at once:

1. **Phase 1 — App Shell, Local Storage & Streaming Parsers**:

   * Scaffold Vite (`base: './'`) + TypeScript + Preact + `vite-plugin-pwa` + Vitest + Playwright.

   * Implement OPFS file store + IndexedDB schema + LRU cache manager + `navigator.storage.estimate()` indicator.

   * Implement Web Worker streaming FB2 parser (`saxes`), random-access EPUB parser (`@zip.js/zip.js`), ZIP codepage handling (`Auto`/`CP866`/`Windows-1251`/`UTF-8`), and a local drag-and-drop / dev test-folder loader so the reader can be tested immediately without cloud auth.

2. **Phase 2 — Reader Engine, Navigation & Ergonomics**:

   * Implement all 3 reading modes (Paginated with Slide/Fade/None animation, Chapter Scroll, Virtualized Continuous Scroll).

   * Implement structural `ReadingAnchor`, invisible 9-zone tap grid, footnotes (inline blue superscript + paginated bottom preview + responsive overlay), chapter-tick progress bar, status bar, TOC, in-book search, jump-to dialog, and book properties.

3. **Phase 3 — Theming, Custom Assets & i18n**:

   * Implement 3-state theme mode (`Light`/`Dark`/`Auto`), independent Light & Dark customizable profiles, AMOLED preset, custom font & background loading, full typography controls, desktop max-width & keyboard shortcuts, and `en`/`ru` i18n.

4. **Phase 4 — Cloud Storage (`StorageProvider` + WebDAV) & Sync**:

   * Implement `StorageProvider` interface and the **WebDAV** adapter (`PROPFIND`, `GET` streaming, `PUT`, `MKCOL`, `DELETE`, `HEAD`) with connection settings UI and an `nginx` CORS guide in `README.md`.

   * Implement manual `catalog.json.gz` builder, `progress-index.json.gz`, `recent.json`, per-book `states/<pathHash>.json`, periodic/manual offline-safe sync, and background remote file update detection.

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

  5. **Large-File Stress Test**: Include a `scripts/generate-test-books.mjs` script that generates a synthetic **8+ MB multi-chapter FB2** and a **large multi-chapter EPUB** into `test-books/` (gitignored), and support dropping user-provided real books (e.g., 8 MB FB2, 275 MB EPUB) into `test-books/` for local dev testing. Verify 100% of chapters parse and render without tab freeze.

  6. **Offline PWA Check**: Verify Service Worker registration and successful reload under Playwright offline mode (`context.setOffline(true)`).

  7. **i18n Check**: Switch between `en` and `ru` and verify all visible labels update with zero untranslated keys.

## 10. Git Workflow, Checkpoints & Session Continuity (`PROGRESS.md`)

Because multi-phase builds may span multiple agent sessions (e.g., network disconnects or token limits), follow these mandatory continuity and rollback rules:

* **Session Startup Protocol**: At the start of every session, BEFORE writing any code:

  1. Read `PROGRESS.md` (create it if it does not exist yet).

  2. Run `git status` and `git log -n 5 --oneline` to inspect the last known-good checkpoint and any uncommitted changes.

  3. Resume strictly from the next unfinished item in `PROGRESS.md`.

* **`PROGRESS.md` Tracking File**:

  * Maintain `PROGRESS.md` in the repository root and update it at the end of every completed subtask or before pausing.

  * Structure `PROGRESS.md` with:

    * **Current Phase & Active Task**

    * **Phase Checklist** (`[x]` done, `[/]` in progress, `[ ]` pending)

    * **Last Verified State** (last commit hash, passing commands: typecheck / build / Vitest / Playwright)

    * **Known Issues & Exact Next Step** (concise instructions so a fresh session can continue immediately without re-discovering context).

* **Atomic Git Checkpoints & Rollback Discipline**:

  * Keep `.gitignore` updated so `node_modules/`, `dist/`, `test-books/`, `.env*`, and Playwright reports are never committed.

  * **Commit after every verified milestone** (e.g., after scaffold, after FB2 parser passes tests, after EPUB parser passes tests, after Paginated mode passes Playwright checks) using clear Conventional Commits (`feat(parser): streaming saxes FB2 worker`, `feat(reader): 9-zone tap grid and footnotes`).

  * **Never commit broken code**: only commit after `npm run typecheck`, `npm run build`, and relevant tests pass.

  * **Mandatory Test Runner Watchdog**: ALWAYS run unit tests via `npm test` (or `node scripts/run-tests-with-timeout.mjs <args>`), **never** bare `vitest`, so synchronous infinite loops fail fast within 45s instead of hanging the agent session.

  * **Keep `AGENTS.md` Synchronized**: Whenever UI layout, navigation, sync protocol, or core architecture changes, update the corresponding sections of `AGENTS.md` in the same commit so it remains the single source of truth.

  * If a complex refactor breaks the build or tests and cannot be resolved quickly, roll back cleanly to the last working commit (`git checkout -- .` or `git reset --hard HEAD`) instead of piling up speculative fixes.

## 11. Future Tauri v2 Native Compatibility & CI/CD Releases

Start and complete the initial implementation as a **web PWA** (Phases 1–5). Design the codebase from day one so wrapping the same Vite + Preact frontend in **Tauri v2** (Desktop + Android) in a future **Phase 6** requires zero UI rewrites:

* **Platform Abstraction Layer (`src/platform/`)**:

  * Never call OPFS, WASM archive extractors, or cloud `fetch()` directly from UI components. Route all platform-sensitive capabilities through clean TypeScript interfaces selected at runtime (`isTauri()`):

    * `StorageProvider`: Web uses CORS-compatible cloud OAuth adapters (OneDrive first); Tauri can add native Rust HTTP adapters (Nextcloud/WebDAV, Yandex Disk, Google Drive, SMB without CORS) **and** a **Local Filesystem Provider**.

    * `LocalFileStore`: Web uses OPFS + IndexedDB; Tauri swaps in direct native filesystem storage (bypassing browser storage quotas for 275+ MB EPUBs).

    * `HeavyComputeAdapter`: Isolate the heaviest workloads — archive extraction (`.zip`, `.7z`, `.rar`), gzip compression, SHA-256 hashing, and optionally streaming FB2/EPUB parsing — behind async interfaces so Web runs them in Web Workers (JS/WASM) while Tauri can offload them to **native Rust commands (`invoke`)** for maximum speed and minimal RAM on Cortex-A53/A73 phones.

    * **Shared Rust Core Crate (Native + `wasm32`)**: When implementing Tauri v2, extract heavy processing (FB2/EPUB streaming parsing, archive extraction, catalog indexing, and full-text search) into a single shared Rust core crate: compiled natively for Tauri Desktop/Android builds and compiled to `wasm32` (`wasm-bindgen` in Web Workers) for the Web PWA so both targets share one parser and indexing codebase.

    * **Touch Gestures (`isTauri()`)**: Pinch-to-zoom font scaling is disabled in the Web PWA solely because mobile browsers (Firefox, iOS Safari, Chrome) intercept two-finger pinch for native/accessibility page zoom. Re-enable pinch-to-zoom font scaling in the Tauri v2 Android build (gated via `isTauri()`), where native WebView pinch-zoom can be disabled cleanly.

    * **Hardware Volume Button Page-Turning (Android)**: Mobile web browsers do not expose physical volume buttons to PWAs. In the future Tauri v2 Android build, intercept `KEYCODE_VOLUME_UP` (previous page) and `KEYCODE_VOLUME_DOWN` (next page) natively in Android `MainActivity` (`onKeyDown` / `dispatchKeyEvent` when the Reader is active and configured) and forward those events to the WebView reader engine.

* **Tauri Local-First Mode (Offline Reader + Optional Cloud Backup)**:

  * In Tauri builds (Android & Desktop), support operating as a traditional local e-book reader that opens books directly from local device folders without requiring a cloud library, with optional cloud backup/sync of reading progress (`states/`, `progress-index.json.gz`, `recent.json`, `settings.json`).

  * Keep the web PWA hosted on GitHub Pages fully functional as a universal zero-install client (with the subset of browser-compatible cloud providers).

* **Automated Release Builds (GitHub Actions)**:

  * Maintain GitHub Actions workflows for:

    * **GitHub Pages PWA deployment** (`dist/`).

    * **Tauri v2 Desktop releases** (Windows, Linux, macOS via `tauri-apps/tauri-action`).

    * **Tauri v2 Android releases** (`.apk`/`.aab` for `aarch64` and `armv7` built on `ubuntu-latest` runners using Android SDK/NDK + release signing keystore from GitHub Secrets; local Android SDK/NDK used during active development).