# Reader and library behavior

## Document navigation

- Recent dates and order follow explicit opens, including opens synced from
  other devices. Older synced entries use their original history timestamp.
  Progress saves, automatic startup resume, page reloads and reader refreshes
  keep the last open date.
- In paginated mode, change the target revision for a new navigation request.
  Recreating the target object with the same revision must not reset a page turn.
  The translator returned by `useI18n` reads the current locale without changing
  identity, so switching languages does not restart the book-loading effect.
- When a local refresh is pending,
  [refresh on open](../src/reader/session/useReaderRefresh.ts) waits up to 2.5
  seconds for the cloud source check and defers the local refresh on timeout.
  On an ordinary open, the source check runs in the background. Limit
  automatic eager chapter repair to one attempt per open.
  Cold EPUB chapters load on demand. If a refresh fails and the previous
  starting chapter is readable, keep reading from it and show the refresh error.
  See [position restoration](books.md#restoring-a-position) for remapping.
- DOCX, DOC and RTF open as reflowable books by default and support all three
  text modes. Enable the device-local layout prompt to choose a book or fixed
  sheets when opening a document. The reader can remember the choice on the
  device for the current edition. Change the layout in Book properties.
  Keep the reading anchor when switching the document layout. Follow heading
  fragments even when multiple headings share one chapter. Intercept DOCX
  bookmark links before the browser can replace the hash route. Allow long
  table cells to break across page columns.
- Fixed sheets for DOCX use the first usable paper size and margins in the
  document, along with supported Word fonts, indents and paragraph spacing.
  DOC, RTF and DOCX without usable page settings use the default A4-like sheet.
  Font fidelity depends on the fonts available on the device.
  They have fit-page and fit-width controls and approximate print pagination.
  Use the plus and minus buttons to adjust sheet magnification on phones.
  Reader progress and bookmarks still use the same text anchors as book mode.
  DOCX sheets flow across adjacent headings and honor manual page breaks,
  paragraph page-break-before settings and page-changing section boundaries.
  Leading and trailing breaks do not create empty sheets. A large document
  can start a fresh sheet when a group reaches 32 chapters, about 41,000
  characters, 256 KiB of HTML or 250 blocks.
- [PDF and DjVu view](../src/components/reader/PdfView.tsx) fits a page to
  the available area. Pages at least 2.5 times as tall as wide start at
  viewport width. Offer both fit buttons. For large PDFs, keep a bounded
  preview and [render the visible region](../src/components/reader/pdfDetail.ts)
  with a small margin at higher resolution. Navigation, saved position and bookmarks use
  the page index independently of text settings. A plain click on the page
  leaves fullscreen unchanged. The wheel turns pages at fit size. When zoomed,
  scroll within the page first and start a fresh gesture at the edge to turn.
  Ctrl + wheel anchors the page point under the pointer, including when the
  page has side margins. Buttons zoom from the center. Touch allows native
  pinch zoom. Render a selectable [PDF.js text layer](../src/components/reader/pdfTextLayer.ts)
  at CSS scale on the current page only. Copy selected PDF text runs with
  explicit line breaks. A password-protected PDF asks for its password only
  when needed; a saved password (shown in book properties) reopens it
  silently. For DjVu, project OCR zones over the scan and copy
  the corresponding substring of the original OCR. Keep the canvas usable if text is
  missing. Cancel superseded renders and bound canvas allocation. Hide reflow controls
  and text search. Keep bookmarks available without an outline.

## Reading modes

Keep [the reader](../src/components/reader/ReaderView.tsx) on the same
[structural position](books.md) through resize, fullscreen transitions,
typography changes and mode switches.

- [Paginated](../src/components/reader/PaginatedView.tsx) renders the active
  chapter in viewport-sized columns. Keep every line visible and eliminate
  vertical scrolling. Remeasure on window and visual viewport resize and after
  fullscreen settles. Allow for lagging Firefox screen measurements. Clamp
  extreme full-page screenshot dimensions only beyond twice the screen size.
  Preserve slide, fade, cover and instant turns, plus line stepping.
  The mouse wheel turns pages over the text and both empty side margins.
  Alt + wheel steps through reflowable text one line at a time.
  Capture the first visible character before reflow. The [column layout
  helpers](../src/reader/columnLayout.ts) temporarily hide the preceding
  content without changing chapter-relative text offsets. Reflow the rest
  from that character and translate horizontally for ordinary page turns.
  When turning back past the new first column, restore the preceding text
  and apply the selected page animation even if the column index stays zero.
  Count the prose fragments without a trailing marker. Restore normal layout
  at chapter start and on chapter changes. When illustrations or fonts load,
  reapply the requested destination until the next turn. Returning to the
  previous chapter must reach its final column after layout settles. Avoid
  anchoring to a provisional line measured before images load.
  Leave unused space after the last
  line of the chapter. A footnote preview may resize the page after a slide
  reaches its destination.
- [Chapter scroll](../src/components/reader/ChapterScrollView.tsx) shows one
  chapter with previous and next chapter navigation.
- [Continuous scroll](../src/components/reader/ContinuousScrollView.tsx) mounts
  the active chapter and its immediate neighbors. Estimate spacer heights for
  the rest and preserve the visible position as measured heights change.
  Markdown always uses this mode and preserves the reading mode preference for
  other books. The contents menu shows nested Markdown headings, and heading
  links can jump across sections. Mermaid diagrams retain their original size.
  Tables, code blocks and diagrams with horizontal overflow scroll inside the
  text column. Swipe horizontally on a touch screen or focus the region and
  press Left or Right.

Use manual history scroll restoration only for reader entries, including
overlays. Other routes use native restoration. Both scroll modes align on
navigation and refine the position when the target loads or layout changes.
Cancel the target on [user scrolling](../src/components/reader/scroll/useScrollIntent.ts).
Use the same whole-pixel text width as the columns. Reuse an already loaded
chapter of the same edition when switching between page and chapter views.
Keep the incoming character offset until the user scrolls, even if the end
of the document limits alignment. If a drawer covers the text after scrolling,
locate the first visible line with a text range before unmounting the view.
Avoid polling scroll position after a jump.

Report the in-chapter page count in all modes from virtual pages
(chapter weight / `charsPerPage`, via `getChapterVirtualPage`), matching
the overall status bar and the TOC. In paginated mode the rendered
column count is used only for navigation and turn bounds, never for
the reported numbers.

Keep justification from stretching spaces inside links
(`text-justify: none` on prose anchors): a space inside a displayed
URL would otherwise expand across the line while the `href` stays
intact and the link still opens correctly.

## Input, notes and navigation

- Open Settings → Reading & Controls → Keyboard shortcuts for the read-only
  reference for keyboard and mouse shortcuts.
- Ctrl + wheel over reflowable book text or its margins changes the body
  font size in one-pixel steps and keeps the current reading position.
  The shortcut uses the same device-local size and limits as the reader
  menu. Browser zoom remains available over the controls and overlays.
- Map the invisible, configurable [3 × 3 grid](../src/reader/tapZones.ts) to the
  visible text container. By default the sides turn pages, top center goes back
  and the other center zones toggle chrome. Links, footnotes, controls and
  active selection take priority. Keep optional horizontal swipe and long-press
  selection. Rapid taps and double-click turns must avoid accidental selection.
  Preserve desktop drag selection and browser pinch zoom.
- Superscript links open the [full note](../src/components/reader/dialogs/FootnoteOverlay.tsx)
  without turning a page. Show a short bottom preview only on paginated pages
  containing markers. Keep the scrollable overlay fullscreen on mobile and
  centered on desktop, with progress and a close control. Test Escape and
  backdrop dismissal on desktop.
- Hide the TOC and ignore its shortcuts for books without chapter navigation.
  Keep bookmarks in the reader menu. TXT uses whole-book progress and preserves
  line breaks, blank lines and spaces. Search includes matches across internal
  segment boundaries. Chapter scroll offers previous and next text controls.
  Book properties in the library and reader let users preview and correct
  the encoding of a cached TXT. Save the current position before reparsing.
  Reopen with the updated text and keep bookmarks attached to the same bytes.
- [Reader refresh](../src/reader/session/useReaderRefresh.ts) attempts a repair
  once per open and retains the readable edition if reparsing fails. The reader
  waits briefly for a pending cloud replacement before using the cached copy.
  It checks the live edition after restoring the position and again after
  subscribing to cloud updates, so a publication during startup is picked up.
  [State saves](../src/reader/session/saveReaderState.ts) check the reading
  edition in the same transaction as the state write. Replacing an edition
  resets the chapter view and prevents older callbacks from saving its position.
- Preserve hierarchy, current chapter, expansion controls and progress in the
  TOC. Filter chapter titles without regard to case, including collapsed
  branches. Show the ancestors of matching chapters. Clearing the search
  restores the previous expansion state and brings the current chapter into view.
  Keep EPUB fragment IDs during sanitization. Resolve the decoded fragment
  after the destination renders in all modes. Fall back to the chapter start.
- Load the [search scanner](../src/reader/bookSearchScan.ts) on demand in
  the parser worker and in the main-thread fallback. Keep imports from the
  reader interface type-only until a search starts.
  Search from the current position or book start. Keep snippets and previous
  and next matches. [EPUB search](../src/parsers/epub/search.ts) reads one
  chapter at a time, using cached HTML when available. It shares the chapter
  sanitizer for cold XHTML, skips image extraction and cache writes, and
  passes cancellation to active XHTML reads and outer ZIP member extraction.
  Support jumping by percentage, virtual page or slider.
  In the desktop layout, drag the progress bar with a mouse or touchpad to
  preview a percentage. Release to jump once or press Escape to cancel.
  Clicking, tapping or activating the bar from the keyboard opens the jump
  dialog. Touch dragging does not seek.
  Book properties show cached cover, bibliographic data, path and cache state.
  If the browser cannot display the cover, the library and book properties
  show the format placeholder. The reader still attempts to display FB2
  illustrations and front covers in their original positions.
  Only a local copy can appear as cached or pinned. History-only entries show
  the original file size when known, including after eviction. Missing sizes
  appear as unknown.
  Show the saved cloud source and relative path in both history and cached
  book properties. Keep the archive member visible after `::` when known.
  WebDAV properties display the login and host when the address includes both.
- Keep page turns on left/right arrows, Page Up/Down and Space. Up/down arrows
  step by line in paginated mode. Preserve Ctrl/Cmd+F for search, T for TOC,
  F for fullscreen, S for sync and Escape for closing overlays or fullscreen.

## Layout

- On launch honor explicit routes. Otherwise resume a recent cached book with
  controls visible, falling back to the library.
- Align the full-width bottom bar across Library, Reader and Settings. Keep
  the first three slots stable, using Menu in the reader's middle slot. The
  reader drawer holds secondary tools. Keep a fullscreen button available
  unless a touch zone already provides it. Collapse labels on narrow screens
  and check for overflow at 320 px.
- Keep chapter ticks and status above the controls, independent of the text
  column width. Show chapter details above the text. Tapping status triggers
  sync. Hide controls in fullscreen and honor the fullscreen progress setting.
  In mobile scroll modes retract and reveal chrome with window scrolling.
- Preserve `viewport-fit=cover` and safe-area padding on interactive chrome,
  dialogs and close buttons. Only the fullscreen reading canvas may zero the
  `--reader-safe-*` insets through the device-local `extendedReadingArea` option.
  See [layout rules](../src/styles/app.css) for breakpoints and sizing.

## Library and cloud browser

- Show [Recent](../src/components/LibraryView.tsx) in batches of 40 without
  waiting for quota scans. Keep the source strip, device picker and desktop
  drop support. Clear unpinned payloads only after confirmation. Show cover,
  progress, last read and cache or provider status. Show the format on cover
  placeholders and in properties. On narrow screens the title spans up to
  two lines, with the actions button in the lower corner. Keep progress and
  the last read date directly below the author. Put the source icon on the
  next line, alongside the cache or pin badge when present.
  Group copies by content hash, `bookId`, or canonical cloud path
  (provider + account-compatible label + relative path including any
  `::member`) — different editions of one book collapse into one row,
  displaying/opening the copy whose edition matches the synced entry.
  Distinguish WebDAV hosts. Match a legacy login to a qualified account
  only when unambiguous. Keep ZIP members separate even when old records
  share the container hash or ID. When competing cached editions each
  match an index entry, prefer a longer text containing the saved passage,
  an expanded chapter list, or the same chapters with a newer server timestamp.
  Pin one cached copy for offline access.
  Unpin, cache removal and history removal apply to the whole displayed group.
  Show pinned books first under a separate heading. Use the same last-read
  order in both sections and hide the headings when no books are pinned.
- A row opens the book. If an uncached book lacks a source binding, offer
  device or cloud lookup with a target hint, or go straight to the file picker
  when no source is connected. Long-press, right-click, the keyboard and the
  actions button open a menu for properties, pinning, cache removal and history
  removal. Confirm cache removal and history removal separately. Cache
  removal preserves the reading record and requires the file again for
  offline reading. History removal clears progress and bookmarks locally
  and propagates through sync. It leaves the original file in place.
  Explain when the action affects several copies.
- Only the latest open, refresh or lookup may update its view. Invalidate late
  results on cancellation, route changes and unmount.
- Switch between Recent and Cached books on the library page. The cached
  view uses local files and metadata, including disconnected sources.
  Merge folders by their full relative path and label files in mixed
  folders with their source. Open or evict the selected copy independently
  and keep its reading history after eviction.
  Downloaded books without reading history appear only in Cached books
  until opened. Cache downloads leave pinning unchanged. Use the actions
  menu to protect a copy from ordinary eviction.
- In the [cloud browser](../src/components/library/CloudBrowserView.tsx), keep
  the path in hash history. Back ascends one folder and returns to Recent at
  root. The Library button takes the place of Menu on the bottom bar and
  returns directly to Recent from any folder. Recent restores the Menu button.
  Preserve updated and resumable badges. Show management actions only
  for writable connections. Open actions in a separate dialog without resizing
  rows. Confirm deletion and invalidate affected listings and catalog entries.
  Check for existing files before uploading and confirm their replacement.
  That check cannot prevent concurrent writes by other cloud clients.
- Search filenames by default. Metadata search uses the opt-in [catalog](cloud-sync.md).
  Dispatch local filtering and sorting to the worker immediately. Debounce
  network searches and ignore obsolete request IDs. Render in batches of 60.
  Preserve natural sorting, the folders-first setting and saved view mode.
  Default to list on narrow screens and details on desktop.

## Preferences

- Settings use the same sections and groups on phones and desktops. On a
  phone, select a section from the main list. On a desktop, the sections
  stay visible beside the group list or editor. Back returns one level and
  restores focus and scroll.
- Editors preview typography, page layout and appearance changes. Apply
  saves the edited fields and preserves unrelated updates received during
  editing. Cancel, Escape and Back discard the draft. Check the desktop column
  width in the reader after applying it. On phones, type exact numbers or use
  the step buttons. For background opacity, a horizontal drag
  adjusts the preview after a short movement threshold. A stationary touch or
  a vertical swipe scrolls without changing it.
- Open **Settings → Parser** to choose whether to prompt for Word and RTF
  layouts, load external book images, or show placeholders for broken
  images. These preferences apply to the current device.

- Confirm typography and tap-grid resets and removal of custom fonts
  or backgrounds before changing saved data. Confirm bookmark deletion
  from either the reader toggle or the bookmark list. Focus Cancel first
  in confirmation dialogs. Escape and browser Back cancel the action.

- Keep independent light and dark profiles. Auto follows the system. Preserve
  Day, Sepia, Night and AMOLED presets. Apply custom assets live. Register
  standalone fonts and [four-face packages](../src/storage/fontFamilyPackage.ts)
  via FontFace. Keep the Firefox `maxZones` repair confined to a copy of affected
  sfnt fonts. Leave WOFF and WOFF2 untouched.
- [Settings](../src/storage/settingsStore.ts) resolve body, heading and
  status/footnote sizes for separate device profiles below and above the
  768 px breakpoint. Resizing must preserve both profiles. Seed both from
  legacy local body and note sizes, desktop alone from legacy heading size.
  Ignore legacy cloud sizes. Sync other font styling and `charsPerPage`.
- Keep the document layout prompt and broken image preferences on the device.
  The prompt is off by default. Broken images display a localized placeholder
  by default and can be skipped silently. The [chapter loader](../src/reader/chapterLoader.ts)
  treats missing cached assets and browser image errors alike. Keep anchor
  markers and text offsets intact and release object URLs on cleanup.
- **Load external book images** is off by default on each device. Enabling it
  requires fresh consent, including on devices that allowed external images
  in Markdown. Image hosts can see the reader's IP address. The reader
  requests only absolute HTTPS URLs, without credentials, a referrer or
  redirects. Hosts must allow the app's origin through CORS.
  The [image loader](../src/reader/externalImages/chapterImages.ts) attempts up
  to eight images per reader view, with a shared budget across mounted
  continuous-scroll chapters. A footnote dialog has its own queue. Each queue
  allows two concurrent requests with an eight-second deadline per attempt.
  The loader accepts static PNG and JPEG files
  up to 2 MiB and two million pixels each, with no side longer than 4,096 pixels.
  Mounted images share budgets of 8 MiB and eight million pixels. Unavailable
  images retain their alternative text, including when offline. Unmounting
  cancels requests and releases the temporary object URLs.
- Use the resolved sizes for sliders, quick controls and CSS. Preserve compact
  mobile headings, centered FB2 titles, language-aware hyphenation, desktop
  text width and graceful fallback when wake lock is unavailable.
- [Localization](../src/i18n/index.ts) supports automatic language selection,
  English fallback and Russian. The app loads the dictionary for the chosen or
  detected language at startup. The installed app caches both dictionaries so
  readers can switch languages offline. The language preference syncs with
  other devices and browser tabs. If a switch fails, the current language stays
  visible. The app retries when connectivity returns and offers a reload if the
  dictionary is still unavailable. The toolbar cycles through Auto, English
  and Russian.
