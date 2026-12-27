# Performance checks

The regular [watchdog suite](quality.md#repository-verification) bounds
repeatable work in reading and sync. Run `npm run perf` for the focused
workloads, counters and informational local timings.

The watchdog checks work counts and outcomes. The production build enforces
the bundle budget. GitHub runs these deterministic checks without timing.
The focused local command runs one untimed warmup and five measured runs
per scenario in the same process, resetting reader or sync state between
runs. It reports the median and median absolute deviation (MAD) in
milliseconds, with operation counters from the first measured run. Short
phases can report zero CPU time when the clock resolution is too coarse.

## Local paired comparison

Run `npm run --silent perf:compare` after regular checks on an idle machine.
With uncommitted application files under `src/`, `public/` or `index.html`,
the baseline is HEAD and the candidate is the working tree. Test and
benchmark harness edits do not affect that selection. Otherwise the command
compares HEAD's first parent with HEAD. Use `-- --base <rev>` to choose a
baseline. Compare only trusted local revisions because the command runs the
application code from both sides.

The command snapshots both sides before running either, then uses the current
workloads and installed dependencies for both. It records a warmup on each
side outside the five pairs, then measures each pair with baseline immediately
before candidate. In each Node reader process, each of the three scenarios
runs once untimed, followed by 16 measured runs. Each run mounts a fresh
reader with a cleared saved position. Each Node sync process runs the
standard scenario untimed before measuring 8,000 idle queue checks and 600
virtual-clock chapter updates. The measured batch starts with an empty
queue. Batching gives short phases more time to register on the CPU clock.
Node timings are total milliseconds per phase across the measured runs.

Node measures process CPU usage and monotonic elapsed time. CPU usage sums
user and system time across the process and can exceed elapsed time when
threads run in parallel. On Windows, short phases can differ by one CPU
clock tick. Elapsed time includes scheduling and varies with machine load.
An advisory needs an increase in at least four of the five pairs and a paired
median increase of at least 30% and 5 ms for elapsed time or 20% and 5 ms
for CPU. The CPU minimum is 20 ms on Windows. A zero CPU baseline cannot
trigger an advisory. A slowdown leaves the command successful and prints
a rerun command pinned to the same baseline. Rerun explicitly when the
PC is idle. Failed workloads or incomplete samples make the comparison
incomplete. Deterministic check failures remain blocking.

To measure local noise, run `npm run --silent perf:compare -- --base HEAD`
from a clean tree on an idle machine. This measures identical application
sources on both sides. Inspect the paired deltas relative to the baseline
for each metric. The report includes the median and MAD for baseline,
candidate and paired differences. MAD is the median distance from the
median. The advisory uses the paired median and includes its MAD as context.
The fixed baseline-first order can pick up drift in temperature or background load
across the pairs, and the advisory is a heuristic.

The [Firefox sample](performance-browser.md) runs when Playwright and its
matching browser are available locally. Set `FOLIO_PLAYWRIGHT_PATH` to an
existing Playwright installation or pass `-- --no-browser` for Node only.
The comparison never starts in CI or downloads a browser. Sample sizes, the
warmup, raw paired measurements and statistics are saved to
`test-results/perf-compare-*/report.json`. The command cleans up the source
snapshots and any browser build scratch space.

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
