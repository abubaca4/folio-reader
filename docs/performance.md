# Performance checks

The regular [watchdog suite](quality.md#repository-verification) bounds
repeatable work in reading and sync. Run `npm run perf` for the focused
workloads, counters and informational reader timings.

Elapsed milliseconds include test-environment scheduling and vary by machine
and load. Use them to investigate changes on the same machine. The checks
assert work counts and outcomes. They have no parser throughput threshold.

## Synthetic books

The shapes use aggregate counts and decimal source sizes from 2,669 matching
comparison records. The 1,930 plain FB2 records had a median size of 0.87 MB,
a 90th percentile of 2.38 MB and a 99th percentile of 5.83 MB. Another 526
were FB2 ZIPs. The 99 EPUB records had a median size of 1.38 MB and a
90th percentile of 21 MB, including assets.

- A typical FB2 has 32 chapters of 128 paragraphs and about 0.82 million
  characters. The test stores generated chapter records and mounts the real
  paginated reader. It checks 24 successive keyboard turns, the mounted
  paragraph count, at most 3,456 layout queries and one saved position.
- A stress EPUB models a 21 MB source with 512 chapters of 192 paragraphs.
  The test creates records on demand at the parser-worker boundary, then uses
  the real chapter loader and continuous reader. It dispatches 120 scroll
  events in 15 bursts, moves across nearby chapters and drags into a distant
  spacer. Each burst can schedule one scroll frame. The test allows three
  mounted chapters, 576 mounted paragraphs, 12 chapter requests, 600 layout
  queries and one saved position. Chapter counts and paragraph density are
  synthetic stress inputs.
- An illustrated EPUB models a 1.38 MB source with 12 chapters ranging from
  3 to 190 blocks and a four-level table of contents. The test expands
  three branches and follows a subsection title to its heading in a long
  chapter. Four image load events change the simulated geometry above
  and below that heading. The test checks that the heading stays visible,
  saves its anchor, then scrolls through a three-block chapter into the next
  illustrated chapter and saves again. It allows three mounted chapters,
  237 blocks, five mounted illustrations, 10 chapter requests, 300 layout
  queries and 12 image URL allocations. Every allocated image URL must be
  revoked by reader close.

The workloads need no personal books, network service or device lab.
The illustrated profile stores seven tiny SVGs in IndexedDB and uses the
reader's normal Blob URL lifecycle. Happy DOM receives repeatable geometry
for the generated blocks and image dimensions. The tests exercise reader
navigation, chapter loading, anchoring and IndexedDB persistence. Layout
costs on a browser and its rendering engine require the [browser
checks](quality.md#browser-checks).

## Sync workload

The real sync engine uses IndexedDB, a memory-backed provider and a virtual
clock. It warms a history of 24 generated books, then measures five idle
minutes, 12 chapter updates two seconds apart, a hidden tab flush, a failed
scheduled transfer, three offline minutes and two minutes without a provider.
It verifies recovery on the online event, a final page-hide upload and
cleanup of the timer and lifecycle hooks.

Five connected idle wakeups each perform one queue count and make zero
provider or compression calls. The reading burst makes one history upload,
at most seven provider requests, at most 16 queue scans including
deduplicating queue writes, and retains the latest pending position. Offline
and unconfigured periodic ticks do no queue or provider work. One failed
request preserves the pending position for the recovery event.

## Production bundle

`npm run build` and `npm run build:analyze` run
[the same budget checker](../scripts/check-bundle-budget.mjs). Each startup
entry must fit within 300 kB raw and 100 kB gzip. The module entry and
preloads in the emitted HTML may use at most 15 JavaScript chunks and
425 kB raw total. The reader chunk must stay outside that eager set and fit
within 105 kB raw. Missing build assets or an absent entry fail the build.

The checker also reports the built service worker's precached file count and
raw footprint when available. Precache size is an informational signal for
offline installation and storage. It includes the lazy reader and supporting
assets. The analyzed build excludes its analysis report from precache.
