# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Active Task

- **Current Phase**: Phase 4.3a+ - reliable device handoff and low-end reading
- **Active Task**: Flow-based paginated rewrite committed as `0.45.0` on `experiment/paginated-offset-fullscreen` (master remains at pre-offset `0.43.4` + test fixes). Awaiting user's real-browser verification on the experiment branch before merging to master.

## Active Work Plan (File-Level)

- [x] `src/reader/scrollChrome.ts` — add `normalizePagedOffset` (line-count offset normalization with chapter-boundary signals).
- [x] `src/components/reader/PaginatedView.tsx` — lineOffset (integer lines) state; Alt+wheel line accumulation; vertical touch drag line scroll; page turns advance one screenful preserving offset; layout height changes preserve absolute line position and width changes preserve the first visible block via its anchor; transform applies Y offset.
- [x] `src/components/reader/ReaderView.tsx` — ArrowUp/ArrowDown in paginated mode request 1-line steps via turnRequest lines.
- [x] Tests (`scrollChrome.test.ts`, `reader.test.ts` wheel semantics), `package.json`, `package-lock.json`, `PROGRESS.md`, `AGENTS.md` — bump minor, run checks and record verification.

Firefox maximized-window fullscreen bug (user screenshots after `0.44.2`): exiting fullscreen jumps ~one screen forward; entering leaves the page shorter than the viewport with empty space below. MCP Firefox (even maximized 2048x1152, stepped resizes, nonzero line offsets) does NOT reproduce — headless transitions are instant, unlike real animated ones. MCP traces did show `lineHeightRef` transiently reverting to the font-size fallback (28) instead of the measured value (23) during transitions, which falsely diverts preservation into the anchor path with wrong line counts.

Update after `0.44.4`: user still reproduces on the real book in BOTH Firefox and Edge (screenshots: bottom lines vanish, empty space below). Likely remaining mechanism: line-math preserves position in *estimated* line units (`H/roundedLh`), but real chapters (headings, short dialogue paragraphs, margins) fit far fewer actual lines per column, so each toggle's conversion drifts and accumulates. Fix direction: make the synchronously captured anchor the primary preservation path on every layout transition (resolve in final layout via actual line boxes), line-math only as fallback when no usable anchor exists.

- [x] `src/components/reader/PaginatedView.tsx` — `measureLineHeightPx` now returns null when unreadable and callers keep the locked value (fallback never overwrites it). Bump `0.44.3`.
- [x] User console capture (`[pagedbg]`, both directions) pinpointed the loss: absolute lines dropped 144→111 between transitions because paths that reposition by page alone (fresh/pending anchor targets, layout-effect clamp, image-hydrate clamp, remount anchor resolve) left a stale/reset line offset, shifting the position by whole pages. Fixed with a unified `resolveAnchorPosition` (page + within-column line offset) used by every repositioning path, offset reset on fresh non-anchor targets, and clamp folding excess lines into the offset; TEMP-DEBUG logging removed. Bump `0.44.4`.
- [x] Reproduced on the user's real book via MCP Edge: estimated-units line-math renders a different first line in fullscreen (actual lines-per-column diverges from `H/lh` on real chapters); roundtrip in est units hid it. Anchor-first counting then exposed two more bugs: per-line fragment tops differing by 1px inflated counts ~2x (fixed by clustering), and `withinTop` double-counted the current shift (both rects already carry it).
- [x] `src/components/reader/PaginatedView.tsx` — anchor-first preservation (usable-anchor guard vs chapter-start fallback captures, line-math fallback only); exact fractional line height everywhere (no rounding drift in transform); fractional line offset from measured within-column pixels so paragraph margins cannot shift the anchor off the viewport top. TEMP-DEBUG removed. Bump `0.44.5`.
- [x] Regression test (anchor wins over line-math on height change); MCP re-verified on the real book in Edge AND Firefox: first-visible block identical across windowed/fullscreen cycles, tx roundtrips exactly (Edge) / within 0.4 line (Firefox).
- [x] Full paginated rewrite (approved, `0.45.0` on experiment branch): CSS-column pagination replaced with flow layout — position is a pixel scroll offset snapped to line tops (paginated = snapped scrolling, like scroll modes). Pages are derived screenfuls for display/progress only; resize/fullscreen re-anchors the first visible line exactly and the viewport always shows a full screenful.
  - [x] `src/components/reader/PaginatedView.tsx` — flow rendering (no columns/sentinel), scrollPx state, line-top cache + snapping, anchor-based resize preservation with ratio fallback, derived pageIndex/totalPages from content height, footnote preview by visible flow range.
  - [x] `src/styles/app.css` — removed column-fill from paginated container.
  - [x] Tests — paginated expectations updated to flow model (Y transforms, content-height page count); wheel/touch/keyboard/tap-zone semantics preserved. 315 green.
  - [x] Verified MCP on the real book (Edge + Firefox, small window height ~485px stage): first-visible block identical across windowed/fullscreen/resize cycles, tx roundtrips (Firefox pixel-identical); width rewrap preserves block (≤1 line drift). Committed on experiment branch only — master remains pre-offset (`0.43.4` + test fixes) until user decides to merge.
- [x] User feedback on `0.45.0`: partial letter fragments peek at the viewport bottom (flow has no column break to align to) and turning at the last screenful stuck at chapter end instead of crossing. Fixed: viewport height snaps down to a line bottom (no partial lines; variation <1 line), fresh fraction/end targets snap to line tops, `turnPage`/`applyScrollPx` cross the chapter boundary when the snapped target cannot advance. Regression test for chapter crossing. Bump `0.45.1`. MCP screenshot on the real book confirms clean line-boundary page ends.
- [x] User feedback on `0.45.1`: the last page must be a regular screenful step with empty space below, NOT clamped so the chapter end sits at the viewport bottom. `turnPage` no longer clamps to maxScroll — the final page starts at the next snapped screenful past the previous start (partial, empty below) and the following turn crosses chapters. Verified live on the real book (MCP Edge: last page viewport height snapped to ~104px of final lines, next turn lands on next chapter page 1). Bump `0.45.2`.
- [x] User feedback on `0.45.2`: repeated back-and-forth turns at the last page crept earlier each cycle (prev used `snapDown(cur-pageH)`, undershooting by up to a line vs the forward snap). Prev now inverts the forward step exactly (`pageStartBeforePx` advances line-by-line until the forward step reaches cur) — MCP cycle on the real book is pixel-stable. Also fixed `stepLine` to step by line-top indices (pixel steps could land inside the same line) and gated `applyScrollPx` chapter-crossing to the actual last line top. Bump `0.45.3`.
- [x] User feedback on `0.45.3`: from a full page already showing the chapter's last line at its bottom, the next turn opened a duplicate last page with only that line instead of crossing. `turnPage` next now crosses chapters whenever the current page already reaches the chapter end (`cur + pageH >= lastBottom`). Verified live on the real book (MCP Edge: from `[8/9]` the next turn lands directly on the next chapter `[1/8]`). Bump `0.45.4`.
- [x] User feedback on `0.45.4`: returning across the boundary landed on a bottom-aligned full screen instead of the exact page left earlier. Replaced the brief return-position recall approach with canonical segmentation: page starts are the deterministic snap sequence from chapter start, and the `'end'` target computes the last canonical start (`canonicalLastPageStartPx`) — no remembered positions. MCP-verified pixel-identical back/forward identity across a real chapter boundary. Bump `0.45.5`.

Firefox fullscreen preservation rewrite (`0.44.2`, baseline `13fc2ec`):

- [x] `src/components/reader/PaginatedView.tsx` — snapshot captures the anchor synchronously at the first transition measure (DOM still in the old layout); settle timer survives layoutSignature effect cleanup (cleared only on unmount/user navigation/chapter change); anchor-path offset counts whole line boxes above the anchor inside its column (no margin drift); line-height changes route to the anchor path; user navigation cancels a pending snapshot and clears the initial-target pending anchor; applied page clamped to the final page count; re-measure also on window/visualViewport resize and after `fullscreenchange` (Firefox can skip the final ResizeObserver delivery).
- [x] `src/reader/scrollChrome.ts` — `clampToScreenSize` only clamps sizes beyond twice the physical screen (expanded-viewport guard); lagging `screen` reports during Firefox fullscreen transitions no longer truncate the page height.
- [x] Tests (`reader.test.ts`, `scrollChrome.test.ts`) — regressions: preservation survives a layoutSignature flip during the settle window, user navigation cancels a pending snapshot, window-resize re-measure path, lagging-screen pass-through.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md`, `AGENTS.md` — bump patch to `0.44.2`, run typecheck/tests/build, live-verified in Firefox MCP (real clicks/keys): enter/exit fullscreen preserves the top paragraph and the page fills the stage in both modes.

Previous milestone: duplicate-hash history merge (`0.43.4`, baseline `56c5136`):

- [x] `src/components/LibraryView.tsx` — dedupe history rows by contentHash (fallback bookId), keeping the latest-opened row's source/icon and merging cached/pinned flags.
- [x] `src/sync/{localHistory,syncEngine}.ts` — adopt the tier-1 contentHash match even when a pathHash-derived syncBookId already exists; drop the loser progress entry locally.
- [x] Tests, `package.json`, `package-lock.json`, `PROGRESS.md` — regression coverage for duplicate-hash history merge and identity adoption; bump patch and verify.
- [x] `src/storage/customAssets.ts` — register FontFaces with `display: 'swap'` so custom-font loading can never hide reader text (fallback renders immediately).
- [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, run checks and record verification.

Previous milestone: paginated screen-size clamp (`0.43.2`, baseline `5c20220`):

- [x] `src/reader/scrollChrome.ts`, `src/components/reader/PaginatedView.tsx` — clamp measured stage size to screen size / visual scale.
- [x] `src/reader/scrollChrome.test.ts` — regression tests for expanded-viewport and zoomed-out clamping.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md`, `AGENTS.md` — bump patch, run checks and record verification.

Previous milestone: fixed Books folder defaults (`0.43.1`, baseline `2003daf`):

- [x] `src/components/library/CloudConnectionsModal.tsx`, `src/i18n/{en,ru}.ts` — hide OneDrive subfolder field in app mode (fixed Books root, stored subpaths preserved); default new Dropbox subfolder to `Books` (field stays editable: clearing it restores root/auto-apply for custom Full Dropbox apps; the shipped app token is App Folder-only, so no root mode is offered).
- [x] `src/components/library/CloudConnectionsModal.test.ts` — cover hidden app-mode subfolder and preserved stored subpath on save.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md`, `AGENTS.md` — bump patch, run checks and record verification.

Previous milestone: hidden app-key fields + OneDrive naming (`0.43.0`, baseline `1a1b117`):

- [x] `src/types/reader.ts`, `src/storage/settingsStore.ts`, `src/components/SettingsView.tsx`, `src/i18n/{en,ru}.ts` — add synced `showCloudAppKeys` (default false) + Settings toggle.
- [x] `src/components/library/CloudConnectionsModal.tsx` — gate Dropbox app-key and OneDrive client-ID fields in add/edit forms on the setting; show OneDrive Client ID in edit when enabled and pass it on save; add name fields to OneDrive add/edit and Dropbox add forms.
- [x] `src/storage/connectionStore.ts` — `updateOneDriveConnection` accepts optional `clientId`/`displayName`; a changed ID/name redirects to re-authorization preserving the name; hydration keeps stored OneDrive display names and metadata flag.
- [x] Tests (`CloudConnectionsModal.test.ts`, `onedrive/connection.test.ts`, settings shape) — default-hidden fields, enabled fields, client-ID change redirect, rename persistence.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump minor, run checks and record verification.

Previous milestone: cloud connection card simplification (`0.42.8`, baseline `f0e6c49`):

- [x] `src/components/library/CloudConnectionsModal.tsx` — remove per-card sync toggle buttons (top sync select kept); move Dropbox/OneDrive reconnect (and OneDrive write upgrade) into edit forms; move metadata catalog toggle + scan control from cards into Dropbox/WebDAV/OneDrive edit forms (extend toggle handler to OneDrive).
- [x] `src/components/library/CloudConnectionsModal.test.ts`, `src/components/LibraryView.test.ts` — update flows: sync switching via the kept top select, metadata/reconnect inside edit forms.
- [x] `opencode.json` (gitignored, local only) — migrate Playwright MCP servers to OpenCode V2 `mcp.servers` shape (drop deprecated `enabled`); verified both servers connect via `opencode mcp list`.
- [x] `.gitignore`, `package.json`, `package-lock.json`, `PROGRESS.md` — include the `.gitignore` change in this commit, bump patch, run checks and record verification.

Previous milestone: empty-create session bootstrap (`0.42.7`, baseline `37b7a4c`):

- [x] `src/storage/onedrive/OneDriveProvider.ts` — for >250 MB uploads create the target file empty via `POST {parent}/children` (name in body, `conflictBehavior: fail`), then open the upload session by item ID with `replace`; conflict falls back to probing the existing file and replacing it. Remove root-path session targets and rename-mismatch handling.
- [x] `src/storage/onedrive/OneDriveProvider.test.ts` — cover empty-create + session-by-ID (drive subfolder, drive root, app folder), conflict-to-replace, and updated retry/recreate/abort flows.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, run checks and record verification.

Previous milestone: rename sessions + sfnt maxZones patch (`0.42.6`, baseline `a5348f3`):

- [x] `src/storage/onedrive/OneDriveProvider.ts` — use the SDK's `rename` conflict behavior for new-file sessions; if the completed item was renamed, delete the copy and fall back to replace. (Live retest: still 400 `invalidRequest` in both modes, so session creation by file-name path is rejected regardless of URL form/behavior.)
- [x] `src/storage/onedrive/OneDriveProvider.test.ts` — cover rename-session creation and renamed-copy cleanup falling back to replace.
- [x] `src/storage/customAssets.ts`, `src/storage/customAssets.test.ts` — patch sfnt `maxp.maxZones` 0 → 1 in a copy at FontFace registration (plain TTF/OTTO only, bounds-checked).
- [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, run checks and record verification.

Previous milestone: OneDrive root-path upload sessions (`0.42.5`, baseline `9d842a8`):

- [x] `src/storage/onedrive/OneDriveProvider.ts` — create new-file upload sessions via the SDK's root-path form (`root:/{path}:/createUploadSession`, approot path resolved from `parentReference` in app mode), drop `fileSize` from the session body, and upload create-first (conflict → probe existing → replace) to remove the expected-404 probe.
- [x] `src/storage/onedrive/OneDriveProvider.test.ts` — cover root-path session URLs (drive root, drive subfolder, app folder), create-first small PUT, and conflict-to-replace sessions.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, run checks and record verification.

Previous milestone: OneDrive Books nesting and upload ceiling (`0.42.4`, baseline `6fe1e75`):

- [x] `src/storage/onedrive/OneDriveProvider.ts` — strip a leading `Books` segment from the configured subfolder in app mode; use single PUT up to Graph's 250 MB limit; harden upload sessions with fragment retry, `nextExpectedRanges` resync, session recreation, and `fileSize`.
- [x] `src/storage/onedrive/OneDriveProvider.test.ts` — cover app-mode `Books` subfolder, a 16 MiB simple PUT, session retry/resync, and session recreation after expiry.
- [x] `src/i18n/{en,ru}.ts`, `README.md`, `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — clarify the app-folder hint, document the upload split, bump patch and verify.

Previous milestone: WebDAV parent-listing MKCOL probe (`0.42.3`, baseline `bfd9012`):

- [x] `src/storage/webdav/WebDavProvider.ts` — list the parent collection (`PROPFIND Depth: 1`) before every MKCOL; create only when the target is absent from the listing, keep MKCOL 405 race fallback.
- [x] `src/storage/webdav/WebDavProvider.test.ts` — cover existing-folder (no MKCOL), missing-folder (MKCOL), and indeterminate-listing fallback flows.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, run checks and record verification.

Previous milestone: WebDAV description (`0.42.2`, baseline `5fb50ad`):

- [x] `src/i18n/{en,ru}.ts` — drop Yandex Disk from the WebDAV provider description.
- [x] `docs/ROADMAP.md` — document that Yandex Disk WebDAV requires a paid plan and browser CORS is unsupported; keep it as a future native API provider.
- [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, run checks and record verification.

Previous milestone: Release-safe dev test books (`0.42.1`, baseline `655d472`):

- [x] `vite.config.ts`, `vitest.config.ts`, `src/vite-env.d.ts` — add the compile-time `__DEV_TEST_BOOKS__` flag and keep the endpoint plugin out of production builds.
- [x] `src/components/LibraryView.tsx` — request `./__dev-test-books/manifest.json` only in non-production builds.
- [x] `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — document, bump patch and verify.

Previous milestone: OneDrive app-folder default, explicit drive access, and editable permissions (`0.42.0`):

- [x] `src/storage/onedrive/{OneDriveProvider,OneDriveProvider.test}.ts` — app-folder book root isolated from sync files.
- [x] `src/storage/{connectionStore,onedrive/config,onedrive/auth,onedrive/auth.test,onedrive/connection.test}.ts` — migrate saved connections, select minimal scopes, edit with incremental consent.
- [x] `src/components/library/CloudConnectionsModal{.tsx,.test.ts}`, `src/i18n/{en,ru}.ts` — add/edit controls and localized hints.
- [x] `AGENTS.md`, `README.md`, `docs/ROADMAP.md`, `package.json`, `package-lock.json` — document, bump minor and verify.

Previous milestone: OneDrive migration and downloads (`0.41.0`):

- [x] `src/storage/onedrive/{OneDriveProvider,OneDriveProvider.test}.ts` — resolve missing download annotation by item ID and use Graph PUT `conflictBehavior=fail` to create history without overwriting.
- [x] `src/storage/{providers,connectionStore}.ts`, `src/sync/{syncEngine,syncEngine.test}.ts` — wire a create-only capability without advertising atomic replacement; route an existing empty index to merge/overwrite choices.
- [x] `README.md`, `AGENTS.md`, `PROGRESS.md` — document limits and verify; retain unreleased version for the already-added opt-in book mutations.

Previous milestone: OneDrive auth retry and opt-in book writes (`0.41.0`, uncommitted):

- [x] `src/storage/onedrive/{OneDriveProvider,OneDriveProvider.test}.ts` — Graph authentication retry, safe Graph diagnostics, app-folder handling and write-capable book operations.
- [x] `src/storage/{onedrive/auth,onedrive/auth.test,onedrive/config,onedrive/connection.test,connectionStore}.ts` — verify callback account/token, select Graph scopes, persist explicitly granted write permission and preserve existing connection IDs.
- [x] `src/App.tsx`, `src/components/library/CloudConnectionsModal{.tsx,.test.ts}`, `src/i18n/{en,ru}.ts` — request write permission explicitly for new or existing OneDrive connections; report missing consent.
- [x] `README.md`, `AGENTS.md`, `docs/ROADMAP.md`, `package.json`, `package-lock.json` — docs, version and verification, no commit.

Previous milestone: Client ID diagnostics (`0.40.1`, uncommitted):

- [x] `src/components/library/CloudConnectionsModal{.tsx,.test.ts}`, `src/i18n/{en,ru}.ts` — distinguish missing, truncated, and malformed client IDs; log safe validation and redirect diagnostics with regression tests.
- [x] `src/storage/{onedrive/config,onedrive/connection.test,connectionStore}.ts` — log safe Microsoft callback error codes and callback state failures.
- [x] `README.md`, `package.json`, `package-lock.json` — document troubleshooting, bump patch and verify.

Previous milestone: OneDrive Personal (`0.40.0`):

- [x] `src/storage/onedrive/{OneDriveProvider,OneDriveProvider.test}.ts` — Graph book browsing, range streaming, sync and provider tests.
- [x] `src/storage/{onedrive/auth,onedrive/config,onedrive/connection.test,connectionStore,index,providers,errors}.ts`, `src/{App,main}.tsx` — lazy MSAL redirect authentication and provider registration.
- [x] `src/components/library/{CloudConnectionsModal.tsx,CloudConnectionsModal.test.ts}`, `src/components/LibraryView.tsx`, `src/i18n/{en,ru}.ts` — add, reconnect and display OneDrive.
- [x] `.github/workflows/deploy-pages.yml`, `AGENTS.md`, `README.md`, `docs/ROADMAP.md`, `package.json`, `package-lock.json` — configure public client ID, document behavior and bump minor.
- [x] Verify the build, unit tests and mocked browser flow; live Microsoft sign-in requires the registered GitHub Pages URL.

Font family packages (baseline `1324ea1`, 0.38.0):

- [x] `src/storage/fontFamilyPackage.ts`, `src/storage/customAssets.ts` — read a bounded `.font.zip` with explicit face names, register four descriptors under one family, retain single-font compatibility.
- [x] `src/components/SettingsView.tsx`, `src/i18n/{en,ru}.ts`, `src/styles/themeAndAssets.test.ts` — picker and regression tests.
- [x] `test-books/inglobal-family.font.zip` — local, gitignored artifact from the four original TTFs, byte-for-byte verification.
- [x] `AGENTS.md`, `README.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — format instructions, minor bump, browser verification and close sessions.

Previous milestone: All local typography sizes (baseline `1bcdcef`, 0.37.0):

- [x] `src/types/reader.ts`, `src/storage/settingsStore.ts`, `src/styles/themePresets.ts` — body/notes local sizes and migration, one JS resolver for profiles and pixel caps.
- [x] `src/App.tsx`, `src/components/SettingsView.tsx`, `src/components/reader/{ReaderView,PaginatedView}.tsx`, `src/styles/{app,tokens}.css`, `src/i18n/{en,ru}.ts` — Apply caps on resize, wire all controls and layout, remove CSS size limiting.
- [x] `src/styles/themeAndAssets.test.ts`, `src/components/SettingsView.test.ts`, `src/sync/syncEngine.test.ts` — migration, responsive limit and no sync payload regressions.
- [x] `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — document, bump minor and verify UTF-8 browser checks, then close test sessions.

Previous milestone: Device-local heading sizes (baseline `bec2a02`, 0.36.1):

- [x] `src/types/reader.ts`, `src/storage/settingsStore.ts`, `src/styles/themePresets.ts` — exclude heading size from synced shape, preserve previous on-disk value for wide screens, independent local defaults and clamps.
- [x] `src/components/SettingsView.tsx`, `src/components/reader/ReaderView.tsx`, `src/styles/{app,tokens}.css`, `src/i18n/{en,ru}.ts` — viewport-aware editor, runtime styling and reset.
- [x] `src/styles/themeAndAssets.test.ts`, `src/components/SettingsView.test.ts`, `src/sync/syncEngine.test.ts` — migration, profile switch and payload regressions. Use UTF-8 test fixtures; close Playwright browser sessions after checking.
- [x] `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — spec, minor bump and verification.

Previous milestone: Mobile headings (baseline `c00654b`, 0.36.0):

- [x] `src/styles/app.css` — resolve an effective heading size inside reader prose, cap it relative to the body only below 768 px, avoid justified title gaps and preserve centered FB2 titles.
- [x] `src/styles/themeAndAssets.test.ts` — regression covering breakpoint/scope and unchanged typography tokens; confirm computed layout in browsers.
- [x] `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — document responsive typography, bump patch, record validation.

Previous milestone: PC → phone handoff without losing progress or bookmarks, responsive library and reader on older phones. Baseline `68d9c5b`, 0.35.0. Resume from unchecked tasks; do not revert other completed slices.

1. [x] `src/sync/{syncEngine,conflictResolution,bookIdentity,localHistory}.ts`, `src/types/book.ts`, `src/components/reader/ReaderView.tsx` (sync/bookmark handlers), `src/sync/syncEngine.test.ts`, `src/reader/reader.test.ts` (conflict tests) — merge simultaneous position changes by furthest progress, preserve explicit bookmark deletion, acknowledge uploads only after success, use fresh remote state incl. backend merge.
2. [x] Provider-side conditional progress writes (caller owns re-read/merge on conflict).
   - [x] `src/storage/{providers,connectionStore}.ts`, `src/storage/{dropbox/DropboxProvider,webdav/WebDavProvider}.ts` — optional versioned methods, lazy forwarding and atomic preconditions.
   - [x] `src/storage/{dropbox/DropboxProvider,webdav/WebDavProvider}.test.ts`, `README.md` — tested success, missing files and stale writes; documented WebDAV validators and CORS. Watchdog: 24 provider tests passed excluding the engine/UI roundtrip. Full suite during parallel edits: 162 passed, 17 failed; roundtrip blocked by `settingsDirty is not defined` in `CloudSyncEngine.runSyncCycle`. Repeat full suite and typecheck at task 8.
3. [x] `src/storage/{cacheManager,db}.ts`, `src/storage/storage.test.ts` — atomic pin/touch without resurrection; release shared archive only when last owner removed, including tombstone paths.
4. [x] `src/reader/chapterLoader.ts`, `src/parsers/{parserClient,epubParser}.ts`, `src/workers/parser.worker.ts`, `src/components/reader/ContinuousScrollView.tsx`, dedicated worker/loader tests — worker cold chapter load, single in-flight extraction, bounded cache/prefetch, inspect other reader parsing paths.
5. [x] `src/components/LibraryView.tsx`, `src/components/LibraryView.test.ts` — render history in batches without waiting for quota scans; last user action wins over stale opens/lookup/metadata probes.
6. [x] `src/components/reader/{TocModal,ReaderView,PaginatedView,ChapterScrollView,ContinuousScrollView}.tsx` (navigation only), `src/reader/` fragment tests — navigate to fragment inside a spine chapter in all modes; fallback if absent.
7. [x] `src/sync/cloudBookLoader.ts`, `src/sync/cloudBookLoader.test.ts`, `src/i18n/{en,ru}.ts`, import helpers as needed — distinguish corrupt replacement from a transport failure, retain valid progress and report parse failure clearly.
   - [x] Follow up worker audit: `src/parsers/{parserClient,epubParser,coverExtractor,headerMetadata}.ts`, `src/workers/parser.worker.ts`, `src/sync/syncEngine.ts` remote reparse; preserve fragment IDs on links/images and move outstanding heavy work off the UI path.
   - [x] Corrected local-import timestamp: restore from reading-state time, not last-open time; preserve legacy `t` fallback. Invalid standalone files no longer leave orphan raw payloads.
   - [x] Integration review: `src/sync/{syncEngine,conflictResolution}.ts` and tests — first-sync timestamps, evicted/reopened history, empty-target precondition, pending first-open writes, settings pull overlap. `src/components/LibraryView.test.ts` — exercise a realistic WebDAV validator.
8. [x] `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — synchronize spec and version; run watchdog tests, typecheck, production build and targeted browser checks. Record any limits/next steps.

Previous milestone: Sequential 64 KiB–16 MiB adaptive downloads with durable resume offsets.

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
  - [x] **4.3c OneDrive Personal**: Lazy read-only book source, opt-in app-folder sync, MSAL SPA authentication, GitHub Pages configuration and mocked tests.

### Phase 5 — Lazy WASM Archives (`.7z`/`.rar`) & Stress Testing
- [ ] **5.1 Lazy WASM Archives**: Dynamic `.7z`/`.rar` extractor loaded strictly on demand, single vs. virtual-folder handling
- [ ] **5.2 Full Stress & Offline Verification**: Large-file performance/memory benchmarks, full PWA offline reload verification across Firefox & Edge

## Last Verified State

- **Paginated line scrolling + fullscreen position preservation (`0.44.1`, baseline `943cd52`)**: `npm test`, `npm run typecheck`, `npm run build`, and `git diff --check` passed. Paginated mode now keeps an integer line offset from the page top: Alt+wheel and ArrowUp/ArrowDown step whole lines, vertical touch drag line-scrolls (long-press selection still wins when stationary/active), page turns advance one screenful preserving the offset, and height changes (fullscreen/chrome) preserve the absolute line position instead of the numeric page index. Verified live via Playwright MCP on the synthetic book: after 3 page turns the top line stayed identical across fullscreen enter/exit/re-enter (a width-only change of a few px initially reset the offset — fixed by anchor-based preservation). Startup entry within budget.
- **Firefox fullscreen transition fix (`0.44.2`, baseline `13fc2ec`)**: `npm test` (312 passed), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Root causes found live in Firefox MCP: stepped intermediate sizes during fullscreen transitions compounded per-measure corrections; the settle timer was cleared by layoutSignature effect cleanup stranding the snapshot; and `clampToScreenSize` trusted a lagging `screen` report (pre-transition window size while already fullscreen), permanently truncating the page height. Preservation now snapshots the anchor synchronously at the first transition measure, resolves exactly once after the size settles (line-box counting for genuine reflows), re-measures on window/visualViewport resize and `fullscreenchange`, and the screen clamp only guards expanded-viewport blowups. Verified live in Firefox MCP with real clicks/keys on the synthetic book (windowed 1000x700 <-> fullscreen 2048x1152): top paragraph preserved across enter/exit/re-enter and the page fills the stage in both modes. Startup entry within budget.

- **Duplicate-hash history merge (`0.43.4`, baseline `56c5136`)**: `npm test` (305/305), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Recent rows are deduped by `contentHash` (fallback `bookId`) with the latest-opened copy's source icon winning and cached/pinned flags merged; identity resolution re-adopts the newest tier-1 same-hash entry over a previously assigned pathHash-derived `syncBookId` (loser progress entry dropped locally, bookmarks merged). Startup entry: 245.69 kB raw / 69.64 kB gzip.

- **Custom font swap display (`0.43.3`, baseline `db08b58`)**: `npm test`, `npm run typecheck`, `npm run build`, and `git diff --check` passed. FontFace registrations now use `display: 'swap'`; a one-off cold deep-link open on the phone (text visible ~0.5s, then a scrollable blank page with changing progress, fixed by visiting Library and back, not reproducible) is most consistent with custom-font registration completing shortly after startup — swap eliminates the invisible-text window regardless of load/failure timing. Startup entry within budget.

- **Paginated screen-size clamp (`0.43.2`, baseline `5c20220`)**: `npm test`, `npm run typecheck`, `npm run build`, and `git diff --check` passed. Paginated stage measurements are clamped to the physical screen size (scaled by visualViewport) so a browser-expanded viewport (Firefox full-page screenshot) cannot produce taller-than-screen pages; the reported incident at `6fcddc9` was not caused by that commit (font import only) and was likely a stuck expanded viewport in the tab, which a fresh PWA window avoided. Startup entry within budget.

- **Fixed Books folder defaults (`0.43.1`, baseline `2003daf`)**: `npm test` (301/301), `npm run typecheck`, `npm run build`, and `git diff --check` passed. OneDrive app mode hides the subfolder field (fixed `approot/Books` root; previously stored subpaths still honored); new Dropbox connections preset the subfolder to `Books` while keeping the field editable (clearing it restores app-root + cloud-config auto-apply for custom Full Dropbox apps — the shipped app token is App Folder-only, so no drive-root mode is offered). Startup entry: 245.43 kB raw / 69.55 kB gzip.

- **Hidden app-key fields + OneDrive naming (`0.43.0`, baseline `1a1b117`)**: `npm test` (301/301), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Dropbox app-key and OneDrive client-ID fields are hidden by default in add/edit forms behind the synced `showCloudAppKeys` setting (Settings → General toggle); OneDrive Client ID is editable in the edit form when shown, with a changed ID re-authorizing under the new registration; connection names are settable for OneDrive (add + edit) and Dropbox add, and stored OneDrive display names now survive hydration/reconnect. Startup entry: 245.66 kB raw / 69.66 kB gzip.

- **Cloud connection card simplification (`0.42.8`, baseline `f0e6c49`)**: `npm test` (299/299), `npm run typecheck`, `npm run build`, and `git diff --check` passed; `opencode mcp list` shows both Playwright servers connected under the migrated V2 config. Per-card sync toggle buttons removed (top sync-backend select kept and still drives the state-aware switch flow); reconnect and OneDrive write-upgrade moved into edit forms; metadata catalog toggle + scan moved from cards into Dropbox/WebDAV/OneDrive edit forms, with `metadataCatalogEnabled` now a real boolean on OneDrive configs (preserved across reconnect). Startup entry: 244.70 kB raw / 69.47 kB gzip.

- **OneDrive empty-create session bootstrap (`0.42.7`, baseline `37b7a4c`)**: `npm test` (299/299), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Live retests showed Graph rejects file-name-path session creation with 400 `invalidRequest` in every tested form (items-parent and root paths, `fail` and `rename`); uploads >250 MB now create the target empty via `POST {parent}/children` and open the session by item ID (`replace`), with conflict falling back to probe + replace. Live retest with the 259 MB file in both modes still needed. Startup entry: 244.68 kB raw / 69.51 kB gzip.

- **OneDrive rename sessions + sfnt maxZones patch (`0.42.6`, baseline `a5348f3`)**: `npm test` (300/300), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Live retest showed root-path session creation still 400 `invalidRequest` with `conflictBehavior: 'fail'` in both modes (the following 404 was our conflict-probe fallback); new-file sessions now use the SDK's `'rename'` and delete/rename-detect via the completed item name before falling back to replace. Verified against the real `inglobalb.ttf`: only it has `maxp.maxZones = 0`, patched to 1 in a copy at FontFace registration. Live retest with the 259 MB file still needed. Startup entry: 244.68 kB raw / 69.51 kB gzip.

- **OneDrive root-path upload sessions (`0.42.5`, baseline `9d842a8`)**: `npm test` (297/297), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Live user report `createUploadSession` 400 `invalidRequest` reproduced by construction: we used `items/{parentId}:/{name}:/createUploadSession`, while the Graph JS SDK creates new-file sessions via `root:/{path}:/createUploadSession` — switched to the root-path form (approot path from `parentReference` in app mode, item form only as fallback), dropped `fileSize` from the body, and made uploads create-first so new files no longer emit the expected-404 existence probe. Still needs live retest with the 259 MB file in both modes. Startup entry: 243.99 kB raw / 69.23 kB gzip.

- **OneDrive Books nesting and upload ceiling (`0.42.4`, baseline `6fe1e75`)**: `npm test` (296/296), `npm run typecheck`, `npm run build`, and `git diff --check` passed. App-mode subfolder `Books` now selects the provisioned `approot/Books` instead of nesting `Books/Books`; uploads up to Graph's documented 250 MB single-PUT limit no longer switch to sessions at 10 MiB, and sessions above it retry fragments with `nextExpectedRanges` resync plus recreation after expiry. Live Graph verification still outstanding — retest the 16 MB upload and >250 MB session on the Pages deployment. Startup entry: 243.99 kB raw / 69.23 kB gzip.

- **WebDAV parent-listing MKCOL probe (`0.42.3`, baseline `bfd9012`)**: `npm test` (292/292), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Sync folder ensures, book-root creation in `testConnection`, and user `createFolder` now list the parent (`PROPFIND Depth: 1`) and MKCOL only when the target is absent, so an existing tree no longer emits 405s; sibling folders found in a listing are cached in `ensuredFolders`, keeping it to one listing per parent per provider lifetime. Startup entry: 243.80 kB raw / 69.14 kB gzip.

- **WebDAV description (`0.42.2`, baseline `5fb50ad`)**: `npm test` (292/292), `npm run typecheck`, and `npm run build` passed. The WebDAV provider description no longer mentions Yandex Disk; the roadmap records that its WebDAV requires a paid business plan and does not support browser CORS, keeping Yandex only as a future native API provider. Startup entry: 243.80 kB raw / 69.13 kB gzip.

- **Release-safe dev test books (`0.42.1`, baseline `655d472`)**: `npm test` (292/292), `npm run typecheck`, `npm run build`, and `git diff --check` passed. The production `dist/` contains no `__dev-test-books` references, while a `--mode development` build still includes the endpoint and Library picker. Startup entry: 243.83 kB raw / 69.17 kB gzip.

- **OneDrive book root and incremental permissions (`0.42.0`)**: 292 watchdog tests passed, as did typecheck, build and diff check. Simulated Microsoft and Graph tests cover app-only scopes, permission escalation and denied consent, stored legacy drive settings and an isolated writable book tree. New app-folder mode is not yet verified on live Graph; check large upload session permissions separately.

- **OneDrive first migration and downloads (uncommitted `0.41.0`)**: 278 watchdog tests passed; final provider/sync subset (66 tests), typecheck, build and diff check passed. Mocked Graph verifies conflict-fail creation, rejection without overwrite, and resolving missing signed URLs by ID for books and sync files. The two fixes still need a live run on the registered Pages deployment. No app-folder book mode was added.

- **OneDrive auth retry and opt-in book writes (`0.41.0`)**: `npm test` (270/270), typecheck, build and diff check passed. Tests use mocked MSAL and Graph; they cover Graph 401 refresh, scoped writes and chunked upload, and consent upgrade without changing the saved source ID or sync selection. The live failure reported at the user's GitHub Pages deployment was not reproduced; retry on that deployment and collect `[OneDrive]` operation and status diagnostics if it persists.

- **OneDrive diagnostics (`0.40.1`)**: Full watchdog run passed 248 tests; after the type-annotation fix, all 7 focused tests, `npm run typecheck`, `npm run build`, and `git diff --check` passed. Regression coverage checks that a 35-character client ID is rejected before the redirect, works on retry with the full ID, and callback diagnostics expose only the safe codes and redirect URI. No live sign-in was performed.

- **OneDrive Personal (`0.40.0`, baseline `6fcddc9`)**: `npm test` (247/247), `npm run typecheck`, and `npm run build` passed. Startup bundle: 236.55 kB raw / 66.88 kB gzip. On the production build, desktop Edge and mobile-width Firefox sent MSAL PKCE/S256 authorize requests to `consumers` with the exact subpath callback; intercepted callbacks displayed localized errors and cleared OAuth data from the URL. Both sessions closed. Edge logged a 404 for the optional local test-books manifest during the loopback smoke. No real Microsoft token or Graph storage was used.

- **Font family packages (`0.39.0`, baseline `1324ea1`)**: `npm test` (228/228), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Edge and Firefox imported the user's `inglobal-family.font.zip` through Settings, selected it for body text, and loaded all four 400/700 normal/italic faces after reload. Both browser sessions closed. Gitignored archive entries were verified byte-for-byte against their original TTFs.

- **All local typography sizes (`0.38.0`, baseline `1bcdcef`)**: `npm test` (227/227), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Edge/Firefox exercised the production Settings sliders and actual UTF-8 FB2 chapter/footnote layout: 56/64/32 px at 1280 px and 35/40/26 px at 390 px with maximum preferences. Both browser sessions were closed.

- **Local heading size profiles (`0.37.0`, baseline `bec2a02`)**: `npm test` (225/225), `npm run typecheck`, `npm run build`, and `git diff --check` passed. Actual Settings screen in Edge/Firefox used UTF-8 and displayed Russian labels correctly. A legacy 47 px size appeared only at 1280 px; the 390 px slider started at 22 px (max 23 with 18 px body) and saved 20 px independently. Both Playwright sessions were closed.

- **Mobile headings (`0.36.1`)**: `npm test` (222/222), `npm run typecheck`, `npm run build`, `git diff --check` passed. Edge and Firefox rendered a long Cyrillic title on a fixture using the reader CSS at 320, 390, 767, 768 and 1280 px. At 390 px, configured 48px / body 18px resolved to 26.91px for h1 and 23.4px for centered FB2 h2; desktop sizing and justified body text were unchanged.

- **Last Commit**: `68d9c5b` (`0.35.0`); handoff and reader reliability changes verified in the uncommitted `0.36.0` working tree. `npm test`: 221/221 across 20 files, including damaged-file recovery, concurrent CAS and last-intent tests. `npm run typecheck`, `npm run build`, `git diff --check` passed; startup 225.18 kB raw / 63.71 kB gzip.
- **Browser smoke**: Real production parser worker, EPUB ingestion, cold chapter load and same-chapter fragment navigation forward and back in paginated mode at 1280×800 on Edge and Firefox. No live cloud accounts used. Mobile-device stress, 275+ MB EPUB, and full offline PWA checks were not repeated.
- **Adaptive downloads (`0.35.0`)**: `npm test` (163 passed), `npm run typecheck`, `npm run build` (startup 220.92 kB / 61.71 kB gzip). Edge and Firefox both wrote a 24 MiB fixture through real OPFS with simulated body transfer timings: reached 16 MiB, checkpointed at byte 5,767,168 during slowdown, requested 145,636 bytes next and produced byte-identical output. This is a correctness check, not a live network benchmark.
- **File actions verification (`0.34.5`)**: `npm run typecheck`, `npm test` (156 tests), `npm run build` (startup bundle within budget). Playwright with a mock WebDAV listing in Edge and Firefox at widths 320, 390 and 1280 px: opening `⋮` left the long ZIP filename row dimensions unchanged; both action buttons stacked vertically within the viewport.
- **Prior milestone (`0.34.4`)**: `npm run typecheck`, `npm test` (`node scripts/run-tests-with-timeout.mjs`, 17 files, 156 tests passed in 8.29s), `npm run build` (0 warnings; `folio-reader@0.34.4`, lazy `dist/assets/SettingsView-wuOFp3Rd.js` `26.10 kB`, lazy `dist/assets/LibraryView-CkHA6o_P.js` `45.03 kB`, main entry `dist/assets/index-psoGQbZT.js` `220.92 kB` / `61.71 kB` gzip, 151 modules, `PWA v2.0.0` `dist/sw.js` precaching 45 entries / `943.38 KiB`)
- **Verified Browsers**:
  - **Microsoft Edge** (`playwright-edge`, `1280x800` & `390x844`): 0 console errors; verified desktop & mobile Recent-First Library (`Book Cache: 31.8 MB`, tap-to-open rows with `Cached` green badge, Pin icon, `⋮` Context Menu with `Book Properties` / `Remove from cache` / `Remove from history`), bottom-bar `[Menu]` opening Library Side Drawer (`Open from file`, `Open from cloud`, `ZIP Filename Encoding`, `Cloud Connections` with `Books + Sync` & `Sync only` badges), and mobile Settings `touch-action: pan-y` (`scrollWidth === 375` / zero horizontal overflow).
  - **Mozilla Firefox** (`playwright-firefox`, `390x844`): 0 console errors; verified localized Russian (`ru`) mobile Library (`scrollWidth === 390`, slim `Кэш книг` bar, bottom-bar Menu opening Library Side Drawer with `Открыть с устройства`, `Открыть из облака`, and cloud connections).

## Known Issues & Exact Next Step

- **Known limitations**: Three Zed buffers showed stale TypeScript diagnostics despite the passing on-disk checks; reload from disk before saving. Versioned WebDAV requires strong ETags exposed to the browser. Physical low-end device benchmarks remain outstanding.
- **Exact Next Step**: Deploy `0.41.0` to the registered GitHub Pages SPA URL. Reconnect, verify the sync probe provisions the app folder and repeat app-folder sync across devices. If it still fails, capture the `[OneDrive]` diagnostic. Test file management after explicit `Files.ReadWrite` consent. OneDrive does not guarantee atomic history writes. Google Drive remains pending.
