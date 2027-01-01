# Folio Reader

Serverless, offline-first Progressive Web App (PWA) e-book reader for **FB2**, **FB3**, **EPUB**, **TXT**, **Markdown**, **DOCX**, **DOC**, **RTF**, **PDF** and **DjVu**, built with **Vite + TypeScript + Preact + Workbox** for desktop and mobile browsers (Chromium-based browsers and Firefox).

Open standalone Markdown (`.md` and `.markdown`) with GitHub-style formatting,
including tables, task lists, code blocks and Mermaid diagrams. Follow heading
links or use the nested contents menu. Markdown opens in continuous scroll.
Wide tables and code blocks scroll horizontally within the page.

Open standalone FB3, Word, RTF, PDF and DjVu documents directly. ZIP and FB2.ZIP archives support
FB2, EPUB and TXT members. Word and RTF text adapts to the reader's font and
screen size. Use the contents menu to jump to headings or follow links in a
Word-generated DOCX table of contents. Complex print layouts can differ from Word.
Enable **Ask how to display DOCX, DOC and RTF files** in **Settings → Parser** to choose
between reflowable book text and fixed sheets when opening these formats.
Fixed sheets offer fit-page and fit-width views with approximate pagination
based on the imported content. Change the layout later in Book properties.
On phones, use the plus and minus buttons to adjust sheet magnification.
Windows Word 1.0, 2.0, 6.0 and Word 95 DOC files retain main text, paragraph
breaks and visible field results. Word 6.0 and Word 95 support full and fast
saves, including supported inline pictures and embedded bitmap previews.
Supported embedded WMF and EMF pictures in Word and RTF files render offline.

Set **Broken images** in **Settings → Parser** to show a placeholder or skip silently when
an imported image is missing or cannot be decoded. This applies when the
importer retained a reference to the image.

Enable **Load external book images** in **Settings → Parser** to load linked
HTTPS images in Markdown, EPUB, FB2, FB3, DOCX, DOC and RTF on this device.
This option is off by default. Image hosts must
allow cross-origin requests and can see your IP address. See the [reader
preferences](docs/reader.md#preferences) for supported formats and limits.

PDF and DjVu display one page at a time. Tall diagrams open at full width.
Use the horizontal arrows to fit the width or press the percentage button
to see the whole page. Point at a detail and use Ctrl + mouse wheel to zoom.
Scroll or drag a blank area to pan. Touchscreens support browser pinch zoom.
Use the contents menu for embedded PDF and DjVu outlines. Cached DjVu files can
pick up an embedded outline on reopen. Drag across text on the current page and
copy with Ctrl+C or the browser menu. Scans need an existing OCR text layer.
The reader prompts for a PDF password when needed and keeps it on the current
device. DjVu support is limited to standalone and bundled files (.djvu or .djv).
Fixed-page search is currently unavailable.

When opening a TXT file, check the text preview. Accept the detected encoding or
search the list (for example, `cp1251` or `KOI8-R`) and select another one.
The reader remembers confirmed choices in the progress index. After sync,
another device can open the same text without asking again. To change the
encoding, open **Book properties → Text encoding** in the library or reader.

**Live App**: [https://abubaca4.github.io/folio-reader/](https://abubaca4.github.io/folio-reader/)

The app's base URL opens the library in a browser. Launching the installed app
without a route resumes the book you left open in the installed app on this device,
if it is still cached. Otherwise it opens the library. Links to specific views
open their destination in either mode.

## Key Features

- **Zero Backend & Path-Agnostic Hosting**: Static `dist/` bundle works cleanly at `/`, `/<repo>/` on GitHub Pages, or any HTTPS subpath without rebuilding (`base: './'`, hash routing `#/...`, runtime OAuth `redirectUri`).
- **Offline-First Storage**: Streams book binaries directly into **OPFS** without loading large EPUBs into JS heap, caches parsed chapters/assets in **IndexedDB**, and supports book pinning & LRU quota management.
- **Large-File Resilience**: Streaming FB2 parser in a Web Worker for 8+ MB FB2 books, plus lazy per-chapter `@zip.js/zip.js` extraction for 275+ MB image-heavy EPUBs.
- **Three Reading Modes & Ergonomics**: Paginated (Slide / Fade / Page Flip Cover animations, zero vertical overflow, plus line-by-line stepping via ArrowUp/ArrowDown, Alt+wheel, and vertical drag), Chapter Scroll, and virtualized Continuous Book Scroll; structural `ReadingAnchor` positions keep your place across fullscreen, resize, and mode switches; customizable 9-zone mobile tap grid, footnotes preview/overlay, hierarchical TOC, in-book search, and safe-area-aware fullscreen chrome.
- **Independent Light & Dark Profiles**: Presets (Day, Sepia, Night, AMOLED Black), granular typography & CSS custom properties, custom uploaded fonts/backgrounds (delta-synced between devices, 10 MiB per asset), and `en` / `ru` localization.
- **Decoupled Cloud Storage & Sync Architecture**: Multi-source `BookSourceProvider` + single `SyncProvider` interfaces, 3-tier cross-source book identity matching (`contentHash`, `providerHashes`, `pathSuffix`, `fileName`), and client-side integrations for Dropbox (OAuth PKCE), WebDAV/NAS, and OneDrive Personal (MSAL + PKCE).
- **Sync, Downloads & Catalog**: Position/bookmark merge with tombstone-based history deletion and snapshot-guarded (CAS) history writes on Dropbox/WebDAV, adaptive resumable cloud downloads (checkpointed, with resume badges), persistent cover thumbnails that survive book-cache eviction, an opt-in extended metadata catalog & search, and automatic or manual ZIP filename encoding for legacy archives.

## Development

Use Node.js 26 with npm 11.21.3 or later to match the install policy.

```bash
npm ci --strict-allow-scripts --no-audit
npm run dev         # Start Vite dev server
npm run verify      # Run all repository checks with compact output
npm run lint        # Oxlint, including hooks and Vitest assertions
npm run quality     # Block new or increased architecture findings
npm run quality:report # Include known debt and suggestions
npm run format      # Apply Oxfmt in place
npm run format:check # Verify formatting without writing
npm run audit       # Check runtime and development dependencies online
npm run typecheck   # Strict TypeScript check (app + Vite/node config)
npm test            # Run watchdog tests with compact status and local logs
npm run perf        # Run synthetic reader and sync workloads
npm run perf:compare # Compare local CPU and elapsed time before and after a change
npm run telemetry   # Report model usage and tool output for the latest attributable commit
npm run hooks:install # Install the documentation decision hook
npm run build       # Audit, then build the static bundle + PWA assets to dist/
npm run build:analyze # Audit, then build with a treemap at dist/stats.html
npm run bundle      # Build with the startup bundle budget, offline after install
npm run bundle:analyze # Build with a treemap and the same budget, offline after install
npm run gen:test-books # Generate synthetic large test books into test-books/ (gitignored)
```

Use `npm run verify -- quality tests` for selected checks and
`npm run verify -- --analyze` when changing lazy chunks. The runner keeps
full logs under `test-results/`. See the [verification guide](docs/quality.md#repository-verification).

The [Pages workflow](.github/workflows/deploy-pages.yml) runs audit, lint,
format verification, architecture checks, typecheck, watchdog tests and the production build on
pull requests and before deployment. Oxlint and Oxfmt cover `src/` (including
tests), `scripts/` and both Vite and Vitest configs. Oxfmt also formats CSS.
Local books, credentials, build output and generated fixtures stay outside
those paths. Lint warnings and obsolete suppression comments fail the check.
The Preact rules check hook order and dependencies. React Compiler restrictions
on refs and mutation are excluded. Tests can use inferred mock types and
assertions specific to individual branches of a test matrix.

Local builds and Pages use the same registry audit. It checks runtime and
development dependencies, fails on low severity or higher, and requires a
reachable npm registry. Use the bundle commands for offline work after
installing dependencies. After resolving advisory findings or restoring
registry access, rerun `npm run build` or `npm run verify` before merging.
Avoid forced downgrades. The scoped `glob` and `node-html-parser`
overrides in [package.json](package.json) cover Workbox and the Preact
prerender plugin. The latter brings in patched `domutils` through `css-select`.
Recheck them when updating their parents and remove them
once the upstream ranges resolve cleanly. Verify the precache and offline
reload after Workbox changes. Review new install scripts with
`npm install-scripts ls` before granting a version-specific approval.

TypeScript 7 runs both project typechecks and supplies the AST for the
[architecture checks](docs/quality.md).
When updating Preact, verify that all three reading modes persist
chapter changes and finish queuing them for sync before flushing on close with
`npm test -- src/reader/readerSync.test.ts`.

Drop real `.fb2` / `.epub` files into `test-books/` for local stress testing. The dev server exposes that folder at `__dev-test-books/` only outside production builds — the endpoint and the library picker entry are compiled out of production bundles, so deployed builds never request the manifest.

## Customize light and dark presets

In **Settings → Appearance**, open **Light Profile** or **Dark Profile**.
Choose a preset, select **Copy preset**, and give the copy a name. You can
edit its colors or background and switch between your saved presets in
**Custom Presets**. To keep an existing unnamed custom profile, copy it
before switching. The light and dark lists are separate. One preset is
selected for each mode, and the reader uses the preset for the current mode.
To use a texture with a built-in color scheme, copy the preset before
applying the texture from **Custom Fonts & Background Textures**.

Select **Delete preset** to remove the selected custom preset and return to
**Day** or **Night**. **Apply** saves your selection and changes. **Cancel**
discards them.

## Import a font family with four faces

In **Settings → Appearance → Custom Fonts & Background Textures**, import a single `.font.zip` to register regular, bold, italic and bold italic as one selectable family. The archive must contain four root-level files named `regular`, `bold`, `italic` and `bold-italic` with `.ttf`, `.otf`, `.woff` or `.woff2` extensions. Folio Reader uses the archive basename as the family name; the original font files are not modified. Packages use the existing asset sync (10 MiB per asset) and work offline after import. Use a client that supports `.font.zip` to render these families on another device.

## Dropbox Setup (App Folder + Client-Side PKCE)

Folio Reader connects directly from the browser to Dropbox using **OAuth 2.0 Authorization Code Flow with PKCE** (`token_access_type=offline`) — **zero backend** and **never uses an App secret**.

### 1. Create a Dropbox App

1. Open the [Dropbox App Console](https://www.dropbox.com/developers/apps) and click **Create app**.
2. **Choose an API**: select **Scoped access**.
3. **Choose the type of access you need**: select **App folder** (limits access strictly to `/Apps/<YourAppName>/`).
   - Dropbox API root `/` maps directly to `/Apps/<YourAppName>/`.
   - New connections preset the books subfolder to `Books` in the connection form (editable; clearing it uses the app root and auto-applies `cloud-config.json` — useful for custom Full Dropbox apps). Sync metadata is stored under `/.cloudreader/`.
4. Enter an app name and click **Create app**.

### 2. Configure Permissions (Scoped Access)

Open the **Permissions** tab in your Dropbox app and enable:

- `files.metadata.read` — list book folders and read `content_hash` / file metadata
- `files.content.read` — stream book downloads and read sync files from `/.cloudreader/`
- `files.content.write` — write the unified progress index (positions, anchors, bookmarks, tombstones), synced settings, and sync assets under `/.cloudreader/`
- `account_info.read` *(optional)* — read account display metadata for multi-account labeling

Click **Submit** at the bottom of the Permissions tab to save scopes.

### 3. Configure OAuth 2 Redirect URIs (SPA / PKCE)

Open the **Settings** tab in your Dropbox app:

1. Copy your **App key** (public client ID). Do **not** use or expose the **App secret** anywhere in client code or `.env` files.
2. Under **OAuth 2 → Redirect URIs**, add the exact base URL(s) where Folio Reader is hosted (including trailing slash, without `#` or query parameters — matching `new URL('./', window.location.href).href`), for example:
   - Local development: `http://localhost:5173/`
   - GitHub Pages: `https://<username>.github.io/<repo-name>/`
   - Self-hosted NAS subpath: `https://nas.example.com/reader/`
3. Ensure **Allow public clients (Implicit Grant & PKCE)** is enabled if presented in App Console settings.

### 4. Configure the Public App Key in Folio Reader

- **Build-time default (`.env.local`)**:
  Create a local `.env.local` file (not committed to git) before running `npm run dev` or `npm run build`:
  ```env
  VITE_DROPBOX_APP_KEY=your_public_dropbox_app_key
  ```
- **Runtime override**:
  Users can also enter or override the public Dropbox **App key** (and optional books subfolder inside the App Folder) in the Cloud Connections form (**Library → Menu → Cloud Connections**) without rebuilding `dist/`. The app-key field is hidden by default — enable **Settings → General → Advanced → Show cloud app key fields (Dropbox / OneDrive)** to reveal it.

## OneDrive Personal Setup (Microsoft Entra / SPA)

1. Register an app in [Microsoft Entra](https://entra.microsoft.com/) with a supported account type that includes **personal Microsoft accounts**. Folio Reader signs in via the `consumers` authority; work or school OneDrive is not supported by this adapter.
2. Under **Authentication → Single-page application (SPA)**, register each deployment's exact base URL, including the trailing slash but without a query or hash. For this repository: `https://abubaca4.github.io/folio-reader/`. Add `http://localhost:5173/` only if you want to test login locally on that port.
3. Under **API permissions → Microsoft Graph → Delegated permissions**, configure `Files.ReadWrite.AppFolder`. Add `Files.Read` if you want to browse outside the app folder, and `Files.ReadWrite` if you want to edit files outside it. Folio Reader requests only the scopes for the selected mode. Sign-in uses Authorization Code with PKCE; no client secret, tenant ID, or object ID is needed in the app.
4. Use the **Application (client) ID**. For GitHub Pages, set repository **Settings → Secrets and variables → Actions → Variables → `VITE_ONEDRIVE_CLIENT_ID`**, then run the Pages workflow to rebuild. For a local build, set `VITE_ONEDRIVE_CLIENT_ID=<application-client-id>` in `.env.local`. This ID is public; you can also enter it manually in the connection form. The client-ID field is hidden by default — enable **Settings → General → Advanced → Show cloud app key fields (Dropbox / OneDrive)** to reveal it.
5. In Folio Reader, choose **Library → Menu → Cloud Connections → Add connection → OneDrive** and select the book location. To sync progress, bookmarks, and settings, select OneDrive separately as the active sync backend.

- **App folder (default):** The reader requests only `Files.ReadWrite.AppFolder` for Graph. Books are writable under `Apps/<app name>/Books`; the reader creates that folder and any configured book subfolder on first use. Sync files are outside the `Books` tree. Uploads up to 250 MB use a single Graph PUT; larger uploads use resumable Graph upload sessions with fragment retry/resync. If Microsoft denies a session in app-folder mode, the reader reports the error without requesting broader access.
- **Drive root:** The reader additionally requests `Files.Read`. Check **Allow changes to OneDrive files** to request `Files.ReadWrite` instead. Leave the subfolder blank for the drive root, or enter a path to an existing folder. Microsoft grants access across your own drive; Folio Reader limits book mutations to the chosen tree and does not act on shared shortcuts.

Older connections keep their drive-root setting. Use **Edit** to switch modes or change the books subfolder. If the new configuration needs broader access, Folio Reader opens Microsoft sign-in and applies the changes only after consent. Switching folders does not move files or change the active sync backend. Selecting a narrower mode changes what Folio Reader requests; it does not revoke a Microsoft grant you already approved.

Sync uses the Microsoft Graph app folder (`Apps/<app name>`), separate from the books subfolder. OneDrive creates it on the first successful app-folder lookup (for example, when probing the sync backend), not when you sign in. Use the same Entra app registration and Microsoft account on each device. Initial migration to an empty OneDrive creates the history file without replacing a file created by another device. If a history file already exists, choose the merge option to retain both histories. Subsequent writes do not have atomic revision checks, so simultaneous writes can still overwrite each other.

If Connect fails before the browser leaves Folio Reader, verify the Application (client) ID is all 36 characters (`8-4-4-4-12`, including hyphens). If the field was prefilled, check the GitHub Actions variable and rebuild after correcting it. For redirect errors, open the browser console, enable **Preserve log**, and filter for `[OneDrive]`. The warnings distinguish MSAL token acquisition, Graph requests (including the app-folder lookup), and requests to signed file URLs, without printing tokens or raw responses. A Graph `401` triggers one forced token refresh; if the error persists, reconnect and check the `[OneDrive]` warning's operation and status.

## WebDAV / Self-Hosted NAS Setup (nginx CORS Example)

Folio Reader connects directly from your browser to WebDAV servers (Nextcloud, Synology NAS, dufs, rclone, nginx + `ngx_http_dav_module`) as both a **Book Source** and a **Sync Backend** (`/.cloudreader/`).

**Revision-checked sync writes:** The WebDAV server must return a strong `ETag` (e.g. `"r42"`, not `W/"r42"`) on the same `GET` that serves the file. The browser must be able to read that header. For an existing file without a usable tag, the versioned operation stops rather than guessing from `Last-Modified` or issuing an unconditional `PUT`. Enable strong ETags or use Dropbox for sync; WebDAV can still serve books.

Allow and forward `If-Match` and `If-None-Match` unchanged, and verify that the WebDAV handler **enforces** them: on a disposable existing file, a `PUT` with a stale `If-Match` or with `If-None-Match: *` must fail (normally `412`) and leave the bytes untouched. CORS configuration alone does not enforce these conditions. A conflict means the caller must read the latest file and merge before retrying.

When Folio Reader is hosted on GitHub Pages or another origin, your WebDAV server must allow cross-origin requests and preflight (`OPTIONS`) checks. Example `nginx` site snippet:

```nginx
location /webdav/ {
    # Allow Folio Reader origin (replace with your GitHub Pages or self-hosted origin)
    set $cors_origin "";
    if ($http_origin ~* "^https://([a-z0-9-]+\.github\.io|localhost(:[0-9]+)?)$") {
        set $cors_origin $http_origin;
    }

    add_header Access-Control-Allow-Origin $cors_origin always;
    add_header Access-Control-Allow-Methods "GET, HEAD, PUT, DELETE, OPTIONS, PROPFIND, MKCOL, MOVE" always;
    add_header Access-Control-Allow-Headers "Authorization, Content-Type, Depth, If-Modified-Since, If-Match, If-None-Match, Range, Destination, Overwrite" always;
    add_header Access-Control-Expose-Headers "Accept-Ranges, ETag, Content-Length, Content-Range, Last-Modified" always;
    add_header Access-Control-Allow-Credentials "true" always;

    if ($request_method = OPTIONS) {
        add_header Access-Control-Allow-Origin $cors_origin always;
        add_header Access-Control-Allow-Methods "GET, HEAD, PUT, DELETE, OPTIONS, PROPFIND, MKCOL, MOVE" always;
        add_header Access-Control-Allow-Headers "Authorization, Content-Type, Depth, If-Modified-Since, If-Match, If-None-Match, Range, Destination, Overwrite" always;
        add_header Access-Control-Max-Age 86400;
        return 204;
    }

    dav_methods PUT DELETE MKCOL COPY MOVE;
    dav_ext_methods PROPFIND OPTIONS;
    create_full_put_path on;
    client_max_body_size 512M;
    proxy_redirect http:// https://;
    absolute_redirect off;
    auth_basic "Folio Reader WebDAV";
    auth_basic_user_file /etc/nginx/.htpasswd;
}
```

## Deploying to GitHub Pages

Deploy the contents of `dist/` together. The generated `index.html` includes
Vite's import map for the hashed JavaScript and split CSS in `assets/`. Keep
their relative paths and use JavaScript MIME types for both `.js` and `.mjs`
files, plus `application/wasm` for `.wasm`. The build validates the emitted
module paths, including worker imports and lazy styles.

Parser worker modules use relative, content-hashed imports. The build keeps
shared code outside the worker entry to avoid rewriting unrelated parser
chunks when a lazy parser changes, and checks for cycles in the emitted
parser worker graph. The precache includes the worker entry, shared modules
and lazy parsers for offline use.

The production build injects the full offline manifest into [src/sw.ts](src/sw.ts).
During an update the old shell stays available while four Workbox installers
share the precache. Unchanged files are reused. All four must finish before
activation and automatic reload. Only the full manifest controls cleanup and
routing. Keep the worker URL at `sw.js` relative to the deployment directory.

Controlled tabs show installation progress for replacement workers and pause
input until automatic reload. The file count covers shell entries absent from
the precache at the start of installation, including new files, changed
revisions and files that were evicted. The dialog stays indeterminate when
every entry is cached or the cache contents cannot be listed.
A failed installation or 30 seconds without progress
or a worker state change returns control to the current shell. On the first
rollout of this feature, tabs still running the previous shell get the dialog
on their next update after reloading into the new shell.

The [Pages workflow](.github/workflows/deploy-pages.yml) runs the development
checks on pull requests to `main` and `master`. It also publishes `dist/` on
manual runs and on matching pushes to those branches, including changes to
scripts and the quality baseline. Documentation-only pushes skip deployment.

1. In your GitHub repository, open **Settings → Pages → Build and deployment** and set **Source** to **GitHub Actions**.
2. *(Optional)* To bake in a default public Dropbox App key, add a repository variable named `VITE_DROPBOX_APP_KEY` under **Settings → Secrets and variables → Actions → Variables** (users can also enter or override the App key at runtime in the Cloud Connections form).
3. In the [Dropbox App Console](https://www.dropbox.com/developers/apps) under **OAuth 2 → Redirect URIs**, add your published GitHub Pages URL (with trailing slash), for example:
   `https://<username>.github.io/<repo-name>/`

## Project documentation

The [quality guide](docs/quality.md) covers architectural limits, reports,
baseline reductions and the workflow for planning and verifying fixes.
See the [performance checks](docs/performance.md), the [local Codex usage
report](docs/telemetry.md) and [documentation decisions](docs/documentation.md)
for their commands and verification rules.

The engineering guides cover [book ingestion and storage](docs/books.md),
[reader and library behavior](docs/reader.md), and [cloud sync](docs/cloud-sync.md).
For format support, follow the [parser checklist](docs/books.md#adding-a-format).
See the [AlReader migration notes](docs/alreader-format.md) for import details.
The [roadmap](docs/ROADMAP.md) describes proposed features and native builds.
[AGENTS.md](AGENTS.md) contains the working rules for coding agents.
