# ROADMAP.md — Folio Reader Future Phases Blueprint

This document supplements `AGENTS.md` with detailed architectural plans for upcoming phases:
1. **Browser-Compatible Cloud Providers** (Phase 4.3+)
2. **Extended Book & Document Formats** (Phase 5)
3. **Tauri v2 Native App Architecture (Desktop + Android)** (Phase 6)

Keeping these plans in `docs/ROADMAP.md` keeps `AGENTS.md` lean while giving agents exact implementation blueprints when starting each phase.

---

## 1. Browser-Compatible Cloud Storage Matrix (Zero-Backend SPA)

All adapters implement `BookSourceProvider` and/or `SyncProvider` (`src/storage/`), using pure client-side auth (PKCE / Token / Basic / SigV4) with zero backend proxy.

| Provider | Role | Browser CORS | Free Tier | Auth & Session Persistence | Implementation Notes & Caveats |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Dropbox** *(Implemented)* | Books + Sync | Full | 2 GB | OAuth 2.0 PKCE + Refresh Token (`offline`) | App Folder (`/Apps/<App>/`) or Full Dropbox; returns `content_hash` in `list_folder`. |
| **Microsoft OneDrive (Personal)** *(Implemented)* | Books (optional write access) + opt-in sync | Graph API + signed transfer URLs | **5 GB** | OAuth 2.0 PKCE (`@azure/msal-browser`) | Requires a public Entra application client ID. Defaults to writable books in the app folder; drive access is opt-in. Sync stays in the app folder; sync writes are not atomic. |
| **WebDAV (NAS / Nextcloud / ownCloud)** | Books + Sync | Requires server CORS | Unlimited (self-hosted) | HTTP Basic / App Password / Bearer | Requires 5–6 CORS headers in `nginx`/Apache for Web PWA. Works with **zero** CORS config in Tauri v2 (unlocking Koofr and Mail.ru WebDAV too). Yandex Disk is not listed here: WebDAV requires a paid business plan and its CORS policy does not support browser clients. |
| **Google Drive (`drive.appdata`)** | **Sync Only** | Full | 15 GB | GIS Token Client (1h access token) | Hidden `appDataFolder` (`drive.appdata` scope) is **non-restricted** — zero CASA security audit, works for unlimited public users. Ideal sync backend for local/multi-source libraries. *(Full Drive `drive.readonly` is restricted to 100 test users without paid CASA audit.)* |
| **S3-Compatible (Backblaze B2, Cloudflare R2, MinIO, Selectel)** | Books + Sync | Bucket CORS config | **10 GB** (B2 / R2) | AWS SigV4 (client-side via `crypto.subtle`) | One adapter unlocks dozens of `rclone`-compatible clouds + self-hosted MinIO. User enters Endpoint, Bucket, Region, Access Key ID, and App Key (scoped strictly to that bucket). |
| **pCloud (EU / US)** | Books + Sync | Full | Up to 10 GB | OAuth 2.0 Implicit/Token Flow | Free app registration without credit card; OAuth tokens do not expire. Must handle both `api.pcloud.com` (US) and `eapi.pcloud.com` (EU) regions. |
| **Box.com** | Books + Sync | Domain allowlist | 10 GB | OAuth 2.0 PKCE | Free tier has a **250 MB single-file upload/storage limit** (cannot host 275+ MB EPUBs). |
| **Yandex Disk** | Books + Sync *(Tauri primary)* | Partial (download redirect CORS issues in browser) | 5 GB | OAuth 2.0 | Reliable in Tauri v2 (native Rust HTTP); in pure browser SPA, direct download redirects may fail CORS depending on Yandex CDN headers. |

### 1.1 Future Virtual Library Views (Authors & Series)
Once a cloud connection opts into `metadata-catalog.json.gz`, the indexed `{ path, title, authors, series, seriesIndex }` records provide everything needed for future **Virtual Library Views** inside `CloudBrowserView` (e.g., grouping by **Authors**, grouping & sorting numerically by **Series / #**, and **All Titles**) with instant offline filtering from the IndexedDB catalog mirror and zero additional cloud requests.

---

## 2. Extended Book, Document & Archive Formats (Phase 5)

Every format parser MUST live in its own **lazy-loaded ES chunk** (`await import('./<format>Parser')` inside `parser.worker.ts` / `ingestService.ts`) so unused formats add **0 KB** to initial startup.

### 2.1 Reflowable Text Formats (Use Existing 3 Reading Modes: Paginated / Chapter Scroll / Continuous Scroll)

| Format | Priority | Parsing Strategy (Browser) | Key Nuances & Edge Cases |
| :--- | :--- | :--- | :--- |
| **`.txt` & Generic Plain Text** (`.log`, `.json`, `.md`, `.ini`, `.csv`) | **High** | Lightweight streaming text splitter (~3 KB) | **Encoding Auto-Detection**: Check UTF-8/UTF-16 BOM → strict UTF-8 validation → Cyrillic frequency/bigram heuristic (`Windows-1251` vs `KOI8-R` vs `CP866` vs `ISO-8859-5`) + manual encoding override in Book Properties/Drawer. Split huge files into virtual chapters (~40–50 KB or detected `Глава`/`Chapter` headings) so pagination stays fast on Cortex-A53. Allow opening any unknown text-like extension (`.log`, `.json`) as plain text (with monospace option for `.log`/`.json`). |
| **`.docx`** (Word OpenXML) | **High** | Reuse existing `@zip.js/zip.js` + `saxes` XML parser on `word/document.xml`, `word/footnotes.xml`, `word/styles.xml`, `word/media/*` | **TOC Extraction**: Parse paragraphs with outline styles (`Heading1`–`Heading6`, `Заголовок 1`–`6`, `<w:outlineLvl>`) into hierarchical TOC + chapters (verify against user's thesis `.docx` in `test-books/`). **Footnotes**: Parse `word/footnotes.xml` and link `<w:footnoteReference w:id="..."/>` directly to Folio Reader's existing inline blue superscript + footnote overlay system! Extract embedded images from `word/media/` via `word/_rels/document.xml.rels`. |
| **`.rtf`** | **Medium** | Lightweight streaming RTF tokenizer | Handle `\ansicpg1251` (Windows-1251) + hex byte escapes `\'xx` + Unicode `\uN?` escapes, skip control groups (`{\*\...}`, fonttbl, colortbl), preserve paragraphs, bold, italic, and headings. |
| **`.doc`** (Legacy Binary Word 97–2003) | **Medium** | Lazy OLE2/CFB container reader + Word FIB/Piece-Table text extractor (`cfb` + lightweight binary parser) | Legacy `.doc` is a proprietary binary stream (`WordDocument` + `0Table`/`1Table`). Reliable extraction of plain Russian/UTF-16LE/CP1251 prose and paragraphs works well in browser; complex tables/floating layouts degrade gracefully to clean paragraphs. (In Tauri v2, can be further hardened in Rust.) |
| **`.fb3`** (FictionBook 3) | **Low** | Reuse `@zip.js/zip.js` + `saxes` | FB3 is a ZIP package (like EPUB) containing `fb3/description.xml`, `fb3/body.xml`, and `fb3/img/*`. Very close to FB2 semantics (`<section>`, `<title>`, `<note>`), easy to add once needed. |
| **`.odt`** (OpenDocument Text) | **Low** | Reuse `@zip.js/zip.js` + `saxes` on `content.xml` + `meta.xml` | Standard ZIP + XML (`<text:h text:outline-level>`, `<text:p>`, `<text:note>`). |
| **`.mobi` / `.azw3` / `.kf8`** | **Low** | Lazy PalmDOC / KF8 binary unpacker (DRM-free only) | Unpacks LZ77/HuffCDIC records into HTML chapters; DRM-protected Kindle files cannot be opened (show clear error). |
| **`.html` / `.htm` / `.mht`** | **Low** | Sanitized HTML-to-IR converter | Reuse existing chapter sanitizer (`xmlSanitize.ts`) + heading-based TOC extraction. |

### 2.2 Fixed-Layout Formats (Dedicated Canvas / Tile Viewer Mode)

Fixed-layout formats **cannot** use CSS multi-column text reflow — they require a dedicated **Fixed-Page Viewer** (`src/components/FixedPageReader.tsx`, lazy-loaded) with smooth pan, zoom, and fit modes:

| Format | Priority | Strategy | Key Nuances & Edge Cases |
| :--- | :--- | :--- | :--- |
| **`.pdf`** | **Medium** | Lazy-loaded `pdfjs-dist` (worker + canvas) | **Non-standard / Giant Pages** (e.g., ultra-tall visual novel decision flowcharts): Standard "Fit Page" shrinks a 10,000px-tall flowchart into an unreadable sliver! Support **3 explicit Fit Modes**: **Fit Width** (default for tall pages, smooth vertical scroll), **Fit Page** (standard book pages), and **Free Pan & Zoom** (pinch/wheel zoom up to 400%+ with **tiled canvas rendering** so a giant zoomed page never blows up mobile GPU texture limits / OOM on Cortex-A53). Also extract PDF outline (`getOutline()`) for TOC and text layer for search. |
| **`.djvu`** | **Low** | Lazy-loaded `djvu.js` (WASM/Worker) | Used heavily for scanned technical/academic Russian books. Renders pages to `<canvas>` inside the same `FixedPageReader` shell (Fit Width / Fit Page / Pan & Zoom). |
| **`.cbz` / `.cbr` / `.cb7`** (Comics / Manga) | **Low** | Reuse ZIP / lazy 7z-WASM + image sequence viewer | Renders sorted images inside `FixedPageReader` (single-page / vertical webtoon scroll / RTL manga option). |

### 2.3 Archive Formats
- **`.zip` / `.fb2.zip`**: Optimize `@zip.js/zip.js` to use native `DecompressionStream('deflate-raw')` without its bundled 129 kB `zip-fs-wasm` legacy codec.
- **`.7z` / `.rar`**: Lazy-loaded WASM (`7z-wasm` / `libarchive.js`) in Web PWA; native Rust extractor in Tauri v2. Single book → open directly; 2+ books → virtual folder browser.

---

## 3. Tauri v2 Native Architecture Plan (Phase 6 — Desktop + Android)

### 3.1 Minimum Android Version
- **Tauri v2 Default**: **`minSdkVersion = 24` (Android 7.0 Nougat)**.
- **Recommended Target**: **`minSdkVersion = 26` (Android 8.0 Oreo)** (or `24` if needed for legacy e-ink/older phones — note that on Android 7–9, the rendering engine is the updatable **Google System WebView** from Play Store, so even an old Android 8 Cortex-A53 phone gets a modern Chromium engine!).
- **CPU ABIs**: Build both `aarch64-linux-android` (64-bit ARM — Cortex-A53/A73 and all modern phones) and optionally `armv7-linux-android` (32-bit legacy phones).

### 3.2 What Stays in JS/TypeScript (Preact) vs. What Moves to Rust

| Layer | Keep in JS/Preact (Shared Web + Tauri) | Move / Add in Rust (`src-tauri/` + shared `folio-core` crate) |
| :--- | :--- | :--- |
| **UI, Themes, Typography, Layout** | **100% JS/Preact + CSS** — Reader views, 3 modes, 9-zone tap grid, footnotes, TOC, Settings, Library, i18n, Safe Area. Zero UI duplication! | None. |
| **Local Library & Caching** | `BookSourceProvider` & `LocalFileStore` TypeScript interfaces. | **Native Local Filesystem Provider**: directly browse user-configured local book folders (e.g., `/storage/emulated/0/Books/` or `F:\Разное\BOOKS`) via Rust `std::fs` / Android SAF without copying files into OPFS, and **lazily extract & cache lossy cover thumbnails** (`coverThumbnails`, max `160×240` WebP/JPEG) for all local books as folders are browsed! |
| **Local Book Cache Policy** | Unified cache indicator UI. | **Single-Active-Local-Book Parsed Cache**: When opening a local filesystem book, keep **only the currently open local book** parsed in cache (auto-evict previously parsed local books on switch so local libraries consume ~0 extra disk space; cloud books remain cached via LRU). Display local library books with the **same green "Available locally / Cached" badge**. |
| **Cloud Networking (`StorageProvider`)** | OAuth PKCE UI & token orchestration. | **Native Rust HTTP Client (`reqwest`)**: bypasses ALL browser CORS restrictions — natively unlocks **any WebDAV** (Nextcloud, Koofr, NAS without nginx CORS), **Yandex Disk** (native API, not WebDAV), **SMB/LAN shares**, and **Google Drive with real refresh tokens**. |
| **Heavy Parsing, Archives & Search** | Web Workers (JS or `wasm32` build of `folio-core`). | **Shared Rust `folio-core` Crate**: streaming FB2 (`quick-xml`), random-access EPUB/DOCX/FB3 (`zip`), native **`.7z` & `.rar` extraction** (5–10× faster than WASM, tiny RAM), fast `SHA-256` content fingerprinting, gzip, and fast full-book search. Can compile to `wasm32` later so Web PWA shares the exact same parser. |
| **Android Hardware & UX** | Event listeners in `ReaderView` (gated by `isTauri()`). | **Kotlin/Rust Native Bridge**: (1) Intercept `KEYCODE_VOLUME_UP` / `KEYCODE_VOLUME_DOWN` in `MainActivity` for hardware page turning; (2) Disable native WebView pinch-zoom (`setSupportZoom(false)`) to re-enable smooth **pinch-to-zoom font scaling**; (3) Native screen **Wake Lock** & **Brightness swipe gesture** on left edge (like AlReader); (4) Zero browser storage-quota eviction & instant background sync. |

### 3.3 Automated CI/CD Releases (GitHub Actions)
- **Web PWA**: `.github/workflows/deploy-pages.yml` (already live).
- **Tauri Desktop**: `tauri-apps/tauri-action` building Windows (`.msi`/`.exe`), Linux (`.AppImage`/`.deb`), and macOS (`.dmg`) attached to GitHub Releases on `v*` tags.
- **Tauri Android**: `ubuntu-latest` runner with Android SDK/NDK + `aarch64-linux-android` Rust target + release signing keystore from GitHub Secrets (`npx tauri android build`), publishing signed `.apk` directly to GitHub Releases.
