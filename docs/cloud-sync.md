# Cloud sources and sync

Parser jobs read the active engine through [currentEngine](../src/sync/currentEngine.ts).
Keep configuration and lifecycle management in [syncEngine](../src/sync/syncEngine.ts)
so staging a replacement can import the parser without a runtime dependency
from the parser back to the engine implementation.

Use [the provider interfaces](../src/storage/providers.ts) for capabilities
and the [setup guide](../README.md) for registration and server configuration.
Each book source has its own ID and tree. The user can select a single sync
backend independently or stay local. Keep directory listings in IndexedDB
`dirCache` by account and normalized path. Show cached listings while refreshing,
evict missing subtrees on `NOT_FOUND` and purge that account on disconnect.
An authentication failure must leave the connection intact.

## What travels between devices

| Data | Ownership and compatibility |
| --- | --- |
| `progress-index.json.gz` | The active backend stores all history, newest first by `t`. Preserve legacy entry arrays and the envelope with `entries` and deletion `tombstones`. Keep identity, source, metadata, position, bookmarks and per-book overrides together, including imported stubs. |
| `settings.json` | Sync [reader preferences](../src/storage/settingsStore.ts) only. Keep device settings, credentials, app keys, client IDs and binary assets out. The visibility preference `showCloudAppKeys` can sync. |
| `assets-manifest.json` and `assets/<id>` | [Asset sync](../src/sync/assetSync.ts) merges by latest update including deletion markers. Skip unchanged SHA-256 payloads. Apply downloads live and support backend migration. Above 10 MiB per asset, keep it local and notify the user. Isolate failures from history and settings sync. |
| `cloud-config.json` | Each supporting source owns its books subfolder and catalog status. Preserve [legacy paths](../src/storage/cloudConfig.ts) on read. Apply configuration for an empty subfolder on connection and at most once per account open or switch. Avoid redundant updates. Changing the pointer never moves remote books. |

### Optional metadata catalog

The [catalog](../src/sync/metadataCatalog.ts) is off by default. Keep its data
in `catalogs/metadata-<sourceKey>.json.gz` in the source's sync directory.
Derive the key from provider, account or URL, and normalized books subfolder.
Retain migration from `metadata-catalog.json.gz`. Mirror locally per source in
IndexedDB. For read-only sources or HTTP 403/405, use the active sync backend.
If none exists, save locally and show a localized notice.

Sync the enable flag through `settings.json` even when the catalog lives
elsewhere. Merge the latest flag per source key independently of the timestamp
for general preferences. Ignore older or mismatched folder flags from
`cloud-config.json`. Apply on startup and after
settings pulls. Check timestamps or ETags once per account open to refresh an
existing catalog. Start scans only on user request. Compare file versions,
show estimated traffic and skipped counts before scanning, then fetch headers
by range. Keep partial results on cancellation.
The [header reader](../src/parsers/metadata/headerMetadata.ts) keeps provider
paths and credentials local. The parser worker reads an FB2 description up to
512 KiB, or the container and OPF entries from EPUB. A stream-only FB2 scan
releases its stream after the description. EPUB and FB2 cover extraction shares
[XML decoding](../src/parsers/xml/encoding.ts) and name and attribute handling
with catalog scans.

## Identifying a book

[Book identity](../src/sync/bookIdentity.ts) is independent of a local cache key.
For an opened file, prefer its content fingerprint. Hash the full file through
256 KiB. Above that, hash the size plus 64 KiB samples from the start, middle
and end. This sampled fingerprint cannot prove byte equality. Resolve identity
again after hashing, even if an earlier path match assigned a sync ID. Prefer
the latest same-hash entry and deduplicate Recent across sources.

For a directory preview use a provider hash when available, without downloading
the book. Strip the account and provider prefix from the source URI, normalize
case and separators and preserve archive member paths. Prefer the longest
matching suffix of at least two segments including the filename. Fall back to
filename alone. Use available title and author to disambiguate matches.
Keep the book ID across a matched edition change and resolve the
[saved anchor](books.md) against the new text.

## Source identity

Use the provider type and a stable account identity for new connections,
book addresses, automatic reopening, update checks and cache isolation.

- For managed services use the full provider-issued user ID. Dropbox uses
  `account_id` including any `dbid:` prefix. OneDrive uses MSAL `homeAccountId`.
  Treat IDs as opaque, case-sensitive strings. Escape reserved characters in
  source URIs and decode once when reading. A shortened display label, email,
  connection name, local slot or application client ID cannot identify an account.
- For self-hosted services such as WebDAV and future FTP providers use the
  server address including any non-default port and the login. Include an
  endpoint path when it distinguishes services on a host. Never put passwords,
  tokens or URL credentials in history. See WebDAV compatibility below.
- Keep existing device-local keys when upgrading or reconnecting to preserve
  tokens, offline files and sync baselines. Resolve the saved account across
  devices even if these local keys differ. Reconnect only to the same known
  account. Adding another account creates a separate connection.
- Require one exact match before contacting a managed source. A missing or
  truncated historical ID cannot establish ownership. Open available cached
  books locally and prompt for a source otherwise. Only a confirmed open may
  associate a file with a new account. Book content and reading progress can
  still match across accounts under the book identity rules above.

## Handoff and deletion

The [sync engine](../src/sync/syncEngine.ts) keeps a baseline per backend in
IndexedDB `syncCache`. With no baseline, merge both histories by union.
Missing entries alone never imply deletion.

1. [Compare positions](../src/sync/conflictResolution.ts) by percentage and
   structural anchor against the baseline, or use the session timestamp when
   the entry has no baseline. A move on one side wins, including a rewind.
   If both moved and content hashes do not conflict, prefer the greater
   percentage. Break remaining ties or edition conflicts by reading-state
   time (`stateUpdatedAt`, falling back to `t`). Adopt the winning anchor.
   Merge `lastOpenedAt` independently by latest user open and use it to order
   Recent, falling back to `t` for legacy history. Opening a book preserves its
   progress. Replacing an edition or refreshing its metadata and position
   preserves its last-opened date.
2. Merge bookmarks separately by stable ID and latest `createdAt`. Retain the
   latest deletion time for each ID in `bookmarkTombstones`. Suppress deleted
   IDs even when an offline device returns. Never reuse IDs.
3. Removing history records the book ID and deletion time locally and in sync.
   Remove its cached content without deleting the remote book. Suppress older
   or equally recent entries. A later explicit reopen clears the tombstone.
4. Read history bytes and version together, including during a backend merge.
   Use conditional writes where supported. On conflict, reread and merge again
   for at most three attempts. Never bypass a missing required validator.
   Acknowledge only successfully synchronized edits. Keep changes made during
   upload pending.

### Switching backends and scheduling

Switching to local preserves history and settings. Disconnecting the active
account removes its baseline and falls back to local. [Probe a new backend](../src/components/library/CloudConnectionsModal.tsx)
before switching. Abort on errors. Pull directly if local history is empty.
For an empty destination offer local upload or starting with empty cloud
history. If both have history, offer merge or explicit replacement in either
direction. Allow cancellation before changing anything. When keeping cached
books during a switch, preserve their existing reading history even if this
device only downloaded the file.

Persist locally and wait for the pending dirty write before flushing on hide,
page hide and reader close. Reader integration tests flush Preact's deferred
unmount cleanup before releasing a held dirty write or resetting the engine.
Flush after uploads that recalculate progress and after debounced chapter changes
(30-second throttle). Pull on return to visibility with throttling. Schedule
the next tick 60 seconds after a completed background or manual sync. A tick
skips offline or when there is no selected provider. An online tick counts
queue rows before loading any entries and flushes dirty work first. With an
empty queue and a mounted reader in a visible tab, it reconciles the history
index so the reader can adopt progress from another device. A revision matching
the saved baseline skips the local merge and backup write. This poll skips
settings, custom assets and cached edition checks. A clean tick in the library
or a hidden tab makes no cloud requests. Preserve pending edits offline or on
network failure and retry when connectivity returns.

## Downloads and replacement

- Folder downloads enumerate supported books before transfer. The user chooses
  whether to include subfolders. The queue runs one book at a time, skips
  current cached copies and leaves successful items available offline after
  cancellation or failure. Cancel or retry from the report. Open ambiguous ZIP
  archives, password-protected PDFs without a saved password, and TXT files
  without a saved encoding manually. The queue stops when it runs out of cache
  space without evicting any books. Replacements remain staged until parsing
  succeeds. A scan and its queue stay bound to the original cloud account.

- An explicit download to cache leaves the file unpinned unless selected
  separately. Keep a new download out of reading history and sync until
  it is opened. Single and folder downloads can attach matching history without
  changing the progress index or queuing sync. Verify the matching history
  entry when publishing the cache. Publish existing reading state and a
  replacement edition together, preserving progress, bookmarks and pins.
  A cloud archive selection commits only the chosen member and checks the
  account again at publication. Cached members can share the downloaded archive.
  Evicting a member releases the raw file when its last owner leaves.
  When a single member is renamed and its original name later returns, keep the
  renamed member's cache key and reading state. Give the returning member its
  own key.

- [Resumable downloads](../src/sync/resumableDownload.ts) use sequential ranges
  for known sizes over 256 KiB. Start at 64 KiB and [adapt](../src/sync/adaptiveDownloadRange.ts)
  for four seconds of body transfer, growing at most fourfold up to 16 MiB.
  Shrink after failures. On a slow 206 response persist the received prefix
  to OPFS and checkpoint offset, size and validators in `partialDownloads`.
  Resume at the first unwritten byte. A full 200 replaces from byte zero.
  Restart on 416 or version change. Preserve retry delays of 1, 2 and 4 seconds,
  interrupted partial files, the resume badge and seven-day cleanup.
- [Open cached books](../src/sync/cloudBookLoader.ts) immediately offline or
  without authentication. Online, bound the metadata probe and allow cached
  fallback on network failure. Compare ETag, revision, size and modification
  time. Parse verified replacements through the same staged import path as
  local files, update the hash, recalculate progress and notify the user.
  Reuse uploaded files for anchor resolution and cover extraction without
  downloading them again.
  Reader and sync checks join a pending replacement for the same cached book.
  Check the live cached edition before a transfer and again before parsing.
  A newer cached parser version defers automatic replacement. A stale parser
  version alone uses retained local bytes. See the
  [parser upgrade rules](books.md#parser-output-versions).
- On pull cycles (manual sync, visibility/startup refresh — not dirty-only
  flushes from reading or the opened-book pull), also download new editions
  of locally cached cloud books. Probe changed or unknown hashes from the
  received index and retry failed updates on the next pull, even if the local
  reading position won the merge and published the previous hash. Equal
  hashes skip the probe regardless of size, except for pending retries.
  Download only on a live ETag/size/mtime change. History-only books without a local
  payload are not downloaded. Pinning only protects a cached copy from
  eviction; it does not gate this update check. Server replacements not
  reflected in the index (external edits) are still caught by the
  open-time probes.
- Duplicate local records of one cloud book (same `syncBookId` and canonical
  path, e.g. cached under legacy and host-qualified WebDAV identities) are
  checked on pull. Start with the edition matching the received hash and
  prefer a verified newer edition. Check the original text anchor from before
  the merge, including in renamed chapters. Distinct accounts require identical
  content or a full text match. Never merge different ZIP members. Commit
  bookmarks, deletion records, pin and duplicate removal together, then release
  the unused file and password. The shared index entry is never tombstoned.
- [Stage cloud replacements](../src/sync/bookReplacement.ts) under separate
  storage keys. Capture reading state before transferring bytes, then prepare
  positions and bookmarks against staged chapters. Publish the parsed edition
  and prepared state together if the cached edition, reading state and cloud
  account still match. Preserve a received position already expressed in the
  new edition. Keep PDF passwords on the device and remember a replacement
  password only for the edition that publishes. Report failed updates and
  retain the readable cached file. A failed first open leaves no history entry.

## TXT encoding handoff

Store the confirmed `textEncoding` and its `textEncodingUpdatedAt` in
`progress-index.json.gz`. Merge the choice by its own timestamp independently
of reading progress. Unknown labels and missing choices fall back to detection.
Match the actual TXT bytes, including individual ZIP members. For files over
256 KiB, additionally require `textEncodingFingerprint`, SHA-256 over the
concatenated SHA-256 digests of consecutive 1 MiB chunks. This covers changes
outside the sampled book identity hash. The fingerprint travels with the choice.
Each new TXT anchor records its decoder and absolute normalized text offset
so offline edits still resolve after a different device changes the encoding.
Apply synced corrections on the next open of a cached book.

## Provider-specific constraints

Save the initiating app route in the tab's pending OAuth session for OneDrive
and Dropbox, including reconnect and consent requests. Clean callback parameters
on the same history entry and restore the route after the provider finishes.
Use Library as the fallback. Preserve newer navigation during login. Only an
ordinary launch with an empty route can resume the last book automatically.

- [Dropbox](../src/storage/dropbox/DropboxProvider.ts) uses OAuth PKCE with
  offline refresh and `/.cloudreader/` for sync. Default the editable books
  subfolder to `Books`. List before creating missing folders or fetching
  optional config. Preserve pagination for listing and native search.
  Use revisions for history updates and create-only mode for absent history.
- [WebDAV](../src/storage/webdav/WebDavProvider.ts) defaults PROPFIND, HEAD
  and GET to `no-store`. List the parent at depth one before MKCOL and keep
  the 405 race fallback. When testing a books path, verify an ambiguous listing
  with a depth-zero request and reject a same-name file. Confirm that the
  collection exists after a 405. Respect read-only mode. Require a strong quoted ETag
  from GET for existing history and send it unchanged in `If-Match`. Create
  missing history with `If-None-Match: *`.
  New history addresses use `user~host@webdav:/path`. The two label parts are
  escaped separately and include the non-default port when present. Sync only
  the login and host in this label. Passwords, tokens and URL credentials stay
  out. Paths are relative to the configured books folder. Local connection
  IDs can survive account changes and differ across devices. Require a unique
  account match before automatically fetching books from history or checking
  for updates. A legacy username alone can match a single compatible connection
  but cannot identify the original server. On ambiguity keep cached books
  readable offline and ask for a source for missing books. Keep WebDAV book
  payloads and resumable downloads separate across account changes.
- [OneDrive Personal](../src/storage/onedrive/OneDriveProvider.ts) uses MSAL
  Browser 5 with a top-level PKCE redirect and the registered SPA URL.
  Pass the captured response to MSAL with `navigateToLoginRequestUrl: false`
  so Folio can restore the initiating route. MSAL uses browser-only auth
  and polls the passive same-origin callback during silent iframe renewal.
  Allow up to 30 days to migrate older MSAL cache entries. OneDrive may
  require reconnecting when the older account is outside that window or the
  browser can no longer decrypt its cache. Token expiration still applies.
  Default to writable `approot/Books` with AppFolder scope.
  Do not duplicate the Books prefix. Honor saved subpaths and legacy drive
  mode. Request consent before expanding drive read or write access and
  reauthorize on client ID changes. Sync stays in the app folder. Initial
  migration uses create-only conflict handling. Concurrent replacements can
  overwrite each other. Native search and extended catalog are unavailable.
- Retry Graph 401 once with forced refresh. Keep diagnostics free of secrets.
  Resolve missing download annotations by item ID. Never send Graph bearer
  tokens to signed transfer URLs. Use simple PUT through the configured limit.
  For larger files create the target by parent ID, handle existing-file
  conflicts and open a session by item ID. Personal drives can reject sessions
  addressed by filename. Use aligned 10 MiB fragments, retry against
  `nextExpectedRanges` and recreate expired sessions on fragment or probe 404.
  On failure, clean up only a confirmed newly created empty file, by ID with
  its original strong ETag in `If-Match`. Never delete an existing upload target.
