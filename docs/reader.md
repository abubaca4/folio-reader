# Reader and library behavior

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
- [Chapter scroll](../src/components/reader/ChapterScrollView.tsx) shows one
  chapter with previous and next chapter navigation.
- [Continuous scroll](../src/components/reader/ContinuousScrollView.tsx) mounts
  the active chapter and its immediate neighbors. Estimate spacer heights for
  the rest and preserve the visible position as measured heights change.

## Input, notes and navigation

- Map the invisible, configurable [3 × 3 grid](../src/reader/tapZones.ts) to the
  visible text container. By default the sides turn pages, top center goes back
  and the other center zones toggle chrome. Links, footnotes, controls and
  active selection take priority. Keep optional horizontal swipe and long-press
  selection. Rapid taps and double-click turns must avoid accidental selection.
  Preserve desktop drag selection and browser pinch zoom.
- Superscript links open the [full note](../src/components/reader/FootnoteOverlay.tsx)
  without turning a page. Show a short bottom preview only on paginated pages
  containing markers. Keep the scrollable overlay fullscreen on mobile and
  centered on desktop, with progress and a close control. Test Escape and
  backdrop dismissal on desktop.
- Preserve hierarchy, current chapter, expansion controls and progress in the
  TOC. Keep EPUB fragment IDs during sanitization. Resolve the decoded fragment
  after the destination renders in all modes. Fall back to the chapter start.
- Search from the current position or book start. Keep snippets and previous
  and next matches. Support jumping by percentage, virtual page or slider.
  Book properties show cached cover, bibliographic data, path and cache state.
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
  drop support. Clear unpinned payloads only after confirmation. Show cover
  or format, progress, last read, cache or provider status and pin action.
- A row opens the book. If an uncached book lacks a source binding, offer
  device or cloud lookup with a target hint, or go straight to the file picker
  when no source is connected. Long-press, right-click and the menu expose
  properties, cache removal and history removal as distinct actions.
- Only the latest open, refresh or lookup may update its view. Invalidate late
  results on cancellation, route changes and unmount.
- In the [cloud browser](../src/components/library/CloudBrowserView.tsx), keep
  the path in hash history. Back ascends one folder and returns to Recent at
  root. Preserve updated and resumable badges. Show management actions only
  for writable connections. Open actions in a separate dialog without resizing
  rows. Confirm deletion and invalidate affected listings and catalog entries.
- Search filenames by default. Metadata search uses the opt-in [catalog](cloud-sync.md).
  Dispatch local filtering and sorting to the worker immediately. Debounce
  network searches and ignore obsolete request IDs. Render in batches of 60.
  Preserve natural sorting, the folders-first setting and saved view mode.
  Default to list on narrow screens and details on desktop.

## Preferences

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
- Use the resolved sizes for sliders, quick controls and CSS. Preserve compact
  mobile headings, centered FB2 titles, language-aware hyphenation, desktop
  text width and graceful fallback when wake lock is unavailable.
- [Localization](../src/i18n/index.ts) supports automatic language selection,
  English fallback and Russian. Sync the language preference. Cycle directly
  with two bundled locales and offer a menu if more are added.
