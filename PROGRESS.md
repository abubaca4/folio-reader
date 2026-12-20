# PROGRESS.md — Folio Reader Implementation Progress

## Current Phase & Field Checks

- **Current Phase**: Phase 4.3a+ - reliable device handoff and low-end reading
- **Follow-up**: [UI redesign](docs/ui-redesign.md) complete in 0.60.0. Next field check is touch behavior on physical Android and a live provider with an authorized test account.

## Active Work Plan

### Parser architecture and safe cache upgrades

**Approved scope.** Migrate all eight parsers incrementally, preserve offline and lazy behavior and make every automatic refresh safe for a previously readable book. The user resumed implementation after the planning handoff at 6cebec2. The audit and design below describe the starting point. See the card table for status and the [books guide](docs/books.md) for current behavior. Deployment and the separate field checks above remain outside this work.

#### Evidence at bb8a159

The working tree was clean. Reviewed the repository rules, [books](docs/books.md), [reader](docs/reader.md), [cloud sync](docs/cloud-sync.md), [quality](docs/quality.md), the prior handoffs, parser and worker paths, storage, sync and reader call sites and their tests. Full `npm.cmd run --silent quality:report -- --json` exited 0. The ignored local report is `test-results/parser-plan-bb8a159.json`. Reproduce it at that revision. There were 207 files, 3,245 functions, mean complexity 4.34, peak 137, 513 known findings, seven advisories and zero new, worse or baseline errors.

Counting each finding once where the primary or related path is `src/parsers` or below it gives **113** known findings.

| Rules | Count | Implication |
| --- | ---: | --- |
| Q101 / Q102 | 3 / 1 | FB2 1,044, EPUB 950, DOCX document 543 code lines. 41 direct files against 15. |
| Q103 / Q104 / Q105 / Q201 | 15 / 1 / 8 / 47 | FB2 ingest 963 lines, open/close complexity 101/98. RTF blocks 137, DOCX open 69, EPUB sanitizer callback 59, local link 45, tolerant drain 43, Word save 36, DOC blocks 33. Also decoder, catalog, PDF, client, ingest and tests. |
| Q301 / Q302 | 6 / 2 | Catalog and cover share a 173-token block and the same attribute helper. Five token pairs and one AST pair touch test setup, including storage, reader, theme and resumable download fixtures. Check overlap before extraction. |
| Q401 / Q402 / Q403 | 17 / 3 / 10 | All reported cycle edges run through dynamic registry imports and the runtime version import, via legacyWordBook for DOC/RTF. Client imports two dialogs and DjVu imports the OCR view. Review unused re-exports, eager index registration, XML and archive helpers and Word types against actual entries. |

Related debt outside that count includes the 345-token self-match in djvuBzz, cloud/library file-store test clones, anchor/localHistory matching, oversized db, localHistory, cloudBookLoader and syncEngine, and complexity 64 for cloud open, 54 for position recalculation and 20 for stageBookReplacement. Avoid unrelated cleanup. Split affected functions in place before renames because allowances include paths, function subjects and clone fingerprints. No new direct files in overfull folders.

Reproduce the full inventory with locations and stable IDs in a checkout of `bb8a1597659b12c73f6419971457efb8b922941c` (PowerShell). The same filter tracks the subtree after moves. Also compare the whole report to catch debt displaced elsewhere.

```powershell
$report = npm.cmd run --silent quality:report -- --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Quality report failed' }
$inventory = $report.findings | Where-Object {
  $_.file -match '^src/parsers(/|$)' -or $_.related.file -match '^src/parsers(/|$)'
}
$inventory | Select-Object id,file,line,value,related
$inventory | Group-Object rule | Select-Object Name,Count
```

#### Design and boundaries

- A type-only contract and a small data-only catalog under `src/parsers/core/` supply format, suffixes, capabilities, version dependencies and execution mode. A separate `registry/` maps formats to literal dynamic imports. Implementations depend downwards on contracts, version data and helpers. No return import to loaders, sync engine or UI. Keep worker URLs valid on moves. Inject interactive prompts at app composition and render OCR at the reader boundary. The existing eager index, registered-only extension listing, provider filters and picker lists disagree. Distinguish aliases, outer archives and provider-only suffixes. Preserve .djv, .djvu, .fb2.zip and plain ZIP routing. Only FB2, EPUB and TXT are currently selectable ZIP members.
- Inheritance alone would force unlike XML policies and pull unrelated code into chunks. Composition alone would repeat lifecycle and cleanup. Use **AbstractBookParser** for the template that matches suffixes, creates per-job context, emits bounded progress, invokes the format, awaits all writes and cleanup, validates and returns a metadata candidate with identity, timestamps, cache-only defaults and version. Keep the registry instances stateless. A separate coordinator owns publication and final success progress. A bounded writer for chapters, footnotes and assets supports staged reads for DOCX forward links. No mandatory whole-file or all-chapters return value.
- **AbstractLegacyWordParser** reads the existing worker byte buffer once and passes the specific block generator and details to the decomposed legacyWordBook builder for bounded chapters, styles, images, HTML, heading fragments, TOC and metadata. RTF details may arrive during iteration. DOC keeps compound streams, piece tables and binary properties. RTF keeps groups, code pages, Unicode escapes and picture controls. **AbstractFixedPageParser** opens a session, checks physical page count, gathers metadata and a bounded valid TOC and always disposes the session. Zero text length and no chapter rows. PDF.js range transport, password loop and destination lookup stay in PDF. DjVu keeps its own worker, range/WASM decoder, NAVM and optional OCR. TXT directly uses the base and a streaming segmenter.
- Use composed `xml/` and `packages/` services instead of two more base classes. Share existing xmlSanitize primitives, qualified/local names, encoding probes, safe escaping, metadata collectors and resource handling only where semantics match. FB2 uses tolerant incremental events, entity recovery and chunked binary data. EPUB uses saxes without namespaces on individual parts, permissive lookup, OPF, NAV/NCX and deferred sanitized XHTML. DOCX streams strict namespace-aware saxes with fatal decoding, DOCTYPE rejection, part/image limits, relationship restrictions, styles, numbering and tables. Share ZIP configuration, lifetime and path building while retaining distinct lookup and external-link policies. Keep outer ZIP separate. Catalog range reads and early exit, cover-only selection and full ingest can compose the same helpers without invoking each other or loading all formats.
- Use a serializable, typed dependency graph independent of the class tree. A format's numeric `BookMetadata.parserVersion` sums each reachable stable ID once, including itself. Track visited and current recursion path separately. Base 5, XML, XML Package, LegacyWord and FixedPage 0, individual counters 0 except DjVu 1. XML covers FB2/EPUB/DOCX, XML Package adds only EPUB/DOCX. Include zero-valued composed dependencies by actual persisted effect, e.g. HTML escaping across six text formats, XML prolog detection for FB2/DOCX and language normalization for FB2/EPUB. No parser bump for catalog-only work. Bump the narrowest affected shared node or specific format for output changes, base for all. Never reset descendants or lower totals. Pure refactors keep numbers. During migration leave the existing v5 writer in service until the guarded cutover. Do not enable v6 early.
- **Refresh** re-reads the live record before deciding and before publishing. Keep source change, cache repair, parser age and TXT preference as independent reasons. Resolve a verified new source first, otherwise combine necessary full work in one pass with the correct decoder. A partial migrator must cover the exact transition and all outstanding work. Automatic version work requires missing version or installed > stored. A higher stored version blocks automatic writes even for combined reasons, including lazy writes, sync and repair. Preserve the readable copy and defer incompatible actions without mislabelling output. Missing raw data keeps existing records and version. Never fetch remotely just to upgrade. Validate eager chapter coverage by indexed keys and on-demand failures, distinguish optional resources, cold EPUB and page-only documents. Bound repair to one attempt per open and edition. Do not scan all text on ordinary opens.
- **DjVu** currently loses failure information in djvu.worker and the named-link fallback in djvuOutline. For intact same-source 5 → 6 with a valid page count and available bytes, promote a validated populated TOC with legacy true in a guarded metadata-only transaction. Re-read only the outline for false, absent or ambiguous true plus empty TOC, since historical errors could look empty. Distinguish present, confirmed absent, permanently malformed optional NAVM and transient I/O or worker failure, including directory reads. Keep useful valid destinations and scans readable on deterministic malformed input, finish once at 6 for a terminal result. On transient failure retain the previous TOC/version, retry on a later open only and never publish a failed initial parse as current. Other stale transitions use safe full parsing. Remove the legacy field on success, never write it for new records.
- **Publication** currently spans per-parser writes, ingest cleanup that can delete all owners, prompt cleanup that can unlink raw bytes, and cloud state writes after commit. TXT stages only some paths. commitBookReplacement checks raw key and sometimes hash, insufficient for a second job on the same bytes. Adapt that transaction and TXT's state comparison. Allocate a unique hidden staging key before any write, independent of archive selection. Preserve the real identity for decoder and password lookup. Borrow unchanged OPFS or fallback bytes read-only. Stream new editions once to an owned unique key. Protect the target and archive siblings from quota eviction. Publish validated rows, metadata, local edition token and any remapped state together by cursor, after comparing expected existence, edition, version, source identity, archive member, decoder and relevant state in the same transaction. Preserve live pin, access and sync fields. Abort on conflict, cancellation or quota. Guard deletion, late callbacks, lazy writes and cleanup by ownership and generation. Keep previous raw data until last-owner release after commit. Separate recoverable post-commit side effects from rollback. OPFS, passwords and sync are outside IndexedDB atomicity.
- **Position and history** use ReaderView, anchor, chapterMetrics, textEncodingAnchors and localHistory. Today readReplacementChapters can materialize all non-TXT chapters and recalculation mainly handles the current anchor. Prepare bounded remapping against staged data before commit. Preserve full phrase priority across renamed/reused chapter IDs, fallback ID/index/block/offset, unresolved anchors, incoming positionContentHash, bookmarks and tombstones, overrides and physical page indices. Keep TXT's independent confirmation time and byte identity, remap by decoded prefixes only on identical bytes and use normalized offsets across changed splits. Retain cache-only status until real open. No new sync entries for background downloads.

#### Execution rules for all cards

Only the two read-only reviews run in parallel (group R). All implementation cards are serial. Paths below are relative to src unless specified. Each code card includes its focused tests, affected import sites, owning guide and link updates, this log, and verified reductions in root quality-baseline.json. Preserve old entry points only while consumed, using type-only or lazy adapters. Keep every commit usable. Follow AGENTS.md for transitions, failed and blocked work, dependent reopening and fresh independent reviews of material plan changes.

For each card record transitions, checks, remaining work and next step. Compare before/after reports by ID, run `npm run quality:prune` for verified stale allowances, inspect reductions only, then run `npm run quality`, lint, format:check, audit, typecheck, targeted watchdog tests and full `npm test`, build and `git diff --check`. Run `npm run build:analyze` for chunk changes. Inspect the actual entry and lazy graph since the budget script only warns. UI changes require en/ru at 390 × 844 and 1280 × 800, keyboard/touch, console and requests. PWA changes require production under a subpath, activation and offline reload. Close sessions and verify only started processes. Documentation-only cards require accuracy, links and diff checks. Commit each verified outcome separately with Conventional Commits. Update package.json and lockfile root together only for shipped changes per AGENTS.md. Keep fixtures, generated reports, secrets and local books out of Git.

#### Cards

| ID | Needs | State | Outcome, file scope and acceptance |
| --- | --- | --- | --- |
| P00 | — | done | PROGRESS.md. Record scope, inspected paths, report and proposed sequence. Working tree originally clean at bb8a159. |
| R1 | P00 | done | Group R, read-only completeness review of this plan against the request. Record findings and resolutions below. |
| R2 | P00 | done | Group R, read-only consistency review of this plan, dependencies and repository constraints. Record findings and resolutions below. |
| P01 | R1, R2 | done | PROGRESS.md. Resolve reviews, check links, card order and diff, commit the planning milestone and present it. **Stop before B01.** |
| B01 | P01 | done | parsers/tests, existing format suites and ignored measurements. Freeze representative normalized metadata, rows, TOC, identities, positions, resource behavior and errors for eight formats. Record cold/warm time, peak memory, loaded chunks, worker and bundle baseline on identical inputs. Track offline import, reopen and lazy loads separately per format and for FB2/EPUB/TXT inside ZIP. Include generated fixtures independent of personal files. |
| B02 | B01 | done | parsers/core, registry.ts, index.ts, parser imports. Extract type contracts and move the existing v5 constant to a leaf temporarily. Remove eager registration after checking consumers. Verify zero Q401, unchanged parse results, no handler loads for discovery. |
| B03 | B02 | done | parsers/core, registry, zipArchive, storage/providers, library pickers, sync format filters. Establish exhaustive descriptors and lazy loader map. Test all aliases, extension listing before loading, overrides, concurrent lookup, retry after load failure, outer ZIP, member allowlist and unchanged provider-only filters. |
| B04 | B03 | done | parsers/core version data and resolver, types/book, version tests. Exercise target 5/6 configuration independently before production cutover. Table-test each individual increment, each family, shared intersections, a diamond and base increment. Unaffected formats stay current. Reject unknowns, missing/duplicate IDs, cycles, negative, fractional or unsafe counters and sums. |
| B05 | B04 | done | root scripts/quality, package scripts or Pages workflow as needed, docs/quality.md. Enforce resolver/config parity and exact BookFormat coverage in local and CI quality checks. Parse Git data without executing it. Compare every saved counter and effective total against HEAD locally and QUALITY_BASE in CI, including masked decreases, deleted IDs, missing data or bad refs. Test prior global v5 adoption, new zero nodes, valid raises and rejection cases via watchdog. |
| B06 | B05 | done | parsers/parserClient, djvuParser, workers/djvuProtocol, App, reader and dialog adapters. Inject lazy dialog callbacks and move OCR DOM rendering to the view. Eliminate all three Q402 findings. Test encrypted password retries, cancel, TXT preview, OCR cleanup and noninteractive fallback. |
| S01 | B06 | done | storage/db and storage/replacement, types/book. Extract guarded commit from commitBookReplacement, preserving callers. Add optional local generation, legacy snapshot checks and state compare-and-swap. Race two same-key jobs, delete/recreate, newer version, state change, pin/touch, abort and forced transaction failure. Verify all stores and last-owner result. |
| S02 | S01 | done | parsers/import, ingestService, storage/replacement, cacheManager. Introduce hidden per-attempt staging and explicit disposal through the existing cloud stage first. Distinguish borrowed and owned raw handles. Reclaim abandoned jobs only after verifying ownership, including other tabs and ZIP siblings. Test failure before member resolution, midway through batches, after worker loss and on restart. No leaked visible rows, live job deletion, borrowed unlink or additional raw copy. |
| S03 | S02 | done | parsers/import, parserClient, workers/parser.worker, format write paths. Route staged jobs' writes and DOCX rereads to the stage. Retain the current public intake until its callers migrate. Wait for pending writes before cleanup. Propagate job cancellation and typed errors through worker, ports and fallback. Verify no visibility before completion, no late writes after abort and final progress only after publication. Keep cloud staging single-layer. Test overlapping jobs in the same worker and direct fallback. |
| S04 | S03 | done | sync/localHistory, reader/anchor and chapterMetrics, parsers/import. Prepare state against staged records with bounded cursor reads. Test inserted and renamed chapters, reused IDs, missing text, incoming new-edition position, shorter scans, bookmark IDs, tombstones and overrides. Verify no all-chapter allocation or eager EPUB body expansion. |
| S05 | S04 | done | parsers/textEncodingChoice, textEncodingAnchors, txtParser, ingestService, import and storage/replacement. Fold existing TXT swap into the guarded transaction. Test confirmed encoding and timestamp across version-only refresh, newer synced choice plus version, manual edit/cancel, legacy choice, 256 KiB boundary, 1 MiB chunk fingerprint, changed unsampled bytes, ZIP member and cross-segment bookmarks. Reject concurrent progress or preference changes. |
| S06 | S05 | done | parsers/import, parserClient, ingestService, localImportHelper, pdfPassword, storage/cacheManager, library archive selection. Switch local imports, cached reparses and ZIP selection to guarded publication. Preserve prior raw file on corrupt same-path import and revise the contrary cloudBookLoader.test assertion while rejecting the corrupt candidate. Verify corrected retry, first-open failure, stream replay safety, quota protection, picker cancellation and two members sharing one source. Assert distinct paths, hashes and correct sizes, including single-member outer size. Verify the sibling stays readable after failure, quota abort, successful replacement and cleanup. Verify one raw unlink only after the final owner leaves. |
| S07 | S06 | done | parsers/epubParser, epubChapterRequest, reader/chapterLoader, workers/parser.worker and storage/replacement. Carry edition through tiny requests and prefetch keys. Guard chapter, note and single-image writes in their transactions. Race delayed extraction with upgrade, equal-version repair and eviction. Verify one in-flight load, bounded prefetch and no stale resurrection. |
| S08 | S07 | done | sync/bookReplacement, cloudBookLoader, syncEngine, localHistory, parsers/pdfPassword. Share preparation and guarded commit for cloud open, upload and pull. Remove post-commit state overwrites and stale metadata puts. Test validators, account isolation, reused uploads, cancellation and quota retry, changed PDF passwords, offline fallback, delayed sync and cleanup. Preserve credentials locally and publish a new password only for the winning edition. |
| S09 | S08 | done | sync/cloudBookLoader, cloudFolderDownload, parsers/import, library archive callbacks. Verify single and batch cache-only imports, matching history, partial downloads, managed account isolation, archive member targeting and last-owner eviction. No history, dirty sync, auto-pin or batch eviction for new downloads. Existing history, pins and progress survive replacement. |
| S10 | S09 | done | parsers/refresh, parserClient, components/reader/ReaderView, reader/chapterLoader and sync replacement callers. Use the same lightweight decision and guarded writer for all reasons, still at v5. Use spies to verify exactly one parse for a stale version alone, and independent source-only, repair-only and TXT-choice-only paths at equal version. Test missing, older by several, equal, higher and combined causes, repeated opens, missing source, empty or corrupt eager rows, cold EPUB, valid fixed pages and cache-only books. On failure open the retained readable copy, report errors appropriately in both locales and never resurrect an evicted one. Persist the missing-raw fixture in IDB separately from the stale caller test. Guard late reader state saves against an edition switch. |
| S11 | S10 | done | workers/djvu.worker, djvuOutline, djvuProtocol, parsers/djvuParser. Separate terminal and transient outcomes end to end under the existing compatibility path. Test absent NAVM, bad BZZ, valid descendants, named links, transient blob reads and worker failure. Preserve usable scans and optional OCR. |
| S12 | S11 | done | parsers/core, refresh, all metadata writers, types/book and version consumers including reader tests. Atomically switch to the checked graph and DjVu migrator. Remove global version and legacy flag writes. Test every 5 → 6 flag/TOC combination, metadata-only promotion, zero page decoding for outline-only work, no repeat on empty, transient retry, skipped versions, no raw, race, stale caller and real fresh imports. Seven totals 5, DjVu 6. |
| F01 | S12 | done | parsers/core, import and concrete parsers. Introduce AbstractBookParser and shared bounded sink, centralize metadata, progress and cleanup using TXT as first adopter. Check standalone and packaged output parity, no new quality IDs, no state shared between concurrent jobs. Apply the template to remaining formats in their own cards. |
| F02 | F01 | done | parsers/txtParser, textEncoding*, tests → parsers/txt. Split decoder scoring, choice and anchor helpers to limits before moving. Verify streaming, 40,960-unit bound, stable IDs, surrogate/CRLF boundaries, encoding corpus, search and watchdog parity. |
| F03 | F02 | done | parsers/legacyWordBook, docParser, rtfParser → parsers/legacyWord. Extract AbstractLegacyWordParser and bounded builder. Adopt from both in place. Check chapter/fragment IDs, nearby headings, scene breaks, details populated late, image reuse and no second buffer. |
| F04 | F03 | done | parsers/docParser, legacyWordCompound and tests → legacyWord/doc. Split compound traversal, properties, runs and field handling. Test compressed/Unicode pieces, hidden stories, images, truncated streams and identical output. |
| F05 | F04 | done | parsers/rtfParser and legacyWord tests → legacyWord/rtf and family tests. Split group state, destinations, controls, text and picture handling. Test nested formatting, escaped bytes, Unicode skips, image bounds and malformed groups. Remove test helper parameter violation. |
| F06 | F05 | done | parsers/pdfParser, pdfPassword, djvuParser and tests → fixedPage with PDF/DjVu adapters, reader clients. Adopt shared session template. Test range-only reads, physical anchors and TOC, no chapter rows, repeated password attempts and cancellation, cleanup on all exits, OCR fallback, worker and asset URLs under subpath. |
| F07 | F06 | done | parsers/catalogHeaderCore, coverExtractionCore, headerMetadata, catalogHeaderPort, coverExtractor → xml and metadata, utils/xmlSanitize. Extract shared name, attribute, prolog and metadata rules. Remove token and AST clones. Test BOM/declaration variants, prefixes, entities, escaped values, partial headers, cover-only extraction, range/stream and worker fallback. |
| F08 | F07 | done | parsers/zipArchive, epubParser, docxPackage, metadata → packages and archive. Share scoped ZIP access and path primitives. Verify exact DOCX relationship rules, EPUB case/percent/fragment fallbacks, missing resources, no external loads, ZIP code pages and README filtering. Close on every error and preserve range reads. |
| F09 | F08 | done | parsers/tolerantXmlStream, fb2Parser and tests → fb2. Separate tokenizer, attribute/entity recovery and FB2 description, notes and binary handlers in place first. Test broken XML, split entities/base64, multiple authors, cover, nested notes and bounded memory. |
| F10 | F09 | done | parsers/fb2Parser → fb2. Finish section, inline, TOC and batch decomposition and adopt template. Test invalid root rollback, nested titles, data-block markers and reading through last chapter of 8+ MB input. Bound outstanding batch writes with backpressure. |
| F11 | F10 | done | parsers/epubParser → epub. Separate container/OPF, spine, NAV/NCX and cover. Adopt template. Check normalized metadata, weights, nested links and no XHTML or body images loaded at open. |
| F12 | F11 | done | parsers/epubParser, epubChapterRequest → epub, reader/bookSearchScan. Split sanitizer, chapter and search paths. Check safe markup, fragments, footnotes, SVG references, one image at a time, cancellation and delayed write races. |
| F13 | F12 | done | parsers/docxDocument, docxStyles, docxNumbering → docx. Decompose event handlers and rendering. Test strict namespaces, headings, bookmarks, forward links, lists, tables, large cells, embedded images and unsafe targets. |
| F14 | F13 | done | parsers/docxParser, docxPackage and tests → docx. Adopt template and package helpers. Verify core metadata, strict decoding, DOCTYPE rejection, 32 KiB feeding, actual and declared byte limits, staged link resolution and resource cleanup. |
| F15 | F14 | done | parsers/parserClient, ingestService, localImportHelper, bookParseError → import and refresh. Complete extraction and retire transitional adapters. Verify worker, no-worker and dedicated routes, transfer lists, prompts, cancellation, local/cloud history linking and no runtime reverse imports. |
| F16 | F15 | done | parsers remaining tests, index, shared test fixtures and directly matching test callers. Split suites and shared setup below limits. Confirm all 113 scoped findings removed by fresh report, no residual parser findings at new paths, no new debt outside, no dead exports or eagerly loaded handlers. |
| V01 | F16 | done | root docs/books.md, docs/reader.md and docs/cloud-sync.md, README.md, docs/quality.md and PROGRESS.md. Verify owning guides already updated per card. Document hierarchy versus composition, dependency and bump examples, migration and rollback, new format checklist including capabilities, lazy worker wiring, precache, fixtures and CI. Check links and remove obsolete instructions. |
| V02 | V01 | done | PROGRESS.md and ignored production measurements. Repeat B01 and the full code gates. Compare entry against measured baseline and 300/100 kB raw/gzip budget, cold/warm time and peak memory over repeated same-device trials. Investigate regressions beyond run variation before closing. Verify bounded reads on large TXT, FB2, 275+ MB image EPUB, DOCX and scans, no extra DOC/RTF copy. In Firefox and Chromium at /folio/ test both sizes/locales, installed shell, activate, disconnect, reload and record an offline import, reopen and expected lazy-load trace for each of the eight formats and each supported ZIP member type. Include encrypted PDF, page/anchor recovery, PDF.js data and DjVu WASM. Distinguish service worker precache downloads from module evaluation. Record console/network and cleanup evidence. Reopen affected cards on failure. |

#### Transition log

P00 pending → active → done. Evidence and decisions above. R1/R2 pending → active in parallel. First reviews received. R1 requested traceable finding IDs, isolated refresh reasons and per-format offline/lazy evidence. Added a reproducible inventory (rerun confirmed 113), S10 dispatch assertions and the B01/V02 matrix. R2 found no ordering conflict and requested explicit ZIP co-owner survival and last-owner tests. Added these to S02/S06. Clarified intermediate staging, stale-caller fixtures and reader writes. R1/R2 remain active for independent verification of the revised plan. No implementation started.

R1/R2 active → done. Two fresh read-only reviews of the revision confirmed coverage and consistency with no outstanding findings. P01 pending → active for final documentation and dependency checks.

P01 active → done. Verified 40 unique cards and 40 prerequisite edges in topological order, all relative links in AGENTS.md and PROGRESS.md, and a clean diff check. Planning milestone only. The 36 remaining cards are pending. Stop for user review. On resumption check Git and this log, then begin B01.

User resumed implementation at 6cebec2. B01 pending → active → done. Added six normalized output snapshots and two fixed-page contract cases with decoder doubles. Watchdog 528 passed, lint, formatting, types, audit, quality (513 unchanged), production build and diff passed. Entry 286.12/81.62 kB raw/gzip, 263 precache entries. Local test-results/bench.cjs and bench.log use generated small files in isolated Chromium contexts under /folio/ after activation, network off. File selection to rendered block/canvas and reload to same target in ms, sampled peak page JS heap MiB (10 ms sampling, excludes worker/native memory). FB2 186/95/6, EPUB 179/90/6, TXT 158/89/6, DOCX 177/90/6, DOC 177/88/7, RTF 74/88/6, PDF 280/189/8, DjVu 179/90/6. Single-member ZIP FB2 177/91/6, EPUB 178/89/6, TXT 158/89/6. No failed requests or page errors. Text formats used parser.worker, TXT loaded its prompt, fixed formats used dedicated workers, DjVu also loaded pdfParser via PdfView. Single smoke trial per case, repeat before drawing performance conclusions. Next B02.

B02 pending → active. Extract leaf contracts and v5, then verify runtime graph and lazy discovery.

B02 active → done. First quality probe rejected extra import lines in two large files. Extracted existing FB2 binary and EPUB MIME helpers unchanged. Removed 17 Q401 edges and the unused eager initializer. Pruned 18 allowances and reduced two sizes. Quality 495 known, no new or worse, discovery test and 529 watchdog tests passed, lint, format, types, audit, build, analyze and diff passed. Entry 283.44/80.94 kB plus a 2.08/0.98 kB index chunk. All 11 offline Chromium probes passed again. Output remains v5. Next B03.

B03 pending → active. Unify lightweight descriptors and lazy lookup.

B03 active → done. Shared descriptor and loader tests passed, including overrides, retry, aliases and ZIP eligibility. Split cloud extension label and dedicated worker check after quality probe. Pruned two exports and reduced a file allowance, 493 known. All 531 watchdog tests, quality, lint, formatting, audit, types, build, analysis and diff passed. Entry 283.40/80.91 kB. Offline /folio/ Firefox en/ru 390 × 844 and 1280 × 800 verified identical picker, no overflow, console or asset errors after retry outside sandbox. Chromium passed all 11 probes. Sessions and servers closed. Next B04.

B04 pending → active. Establish the independent target graph without activating it.

B04 active → pending → active → done. Added explicit error assertions after lint feedback. 30 graph tests and 561 total watchdog tests passed. Quality 493 known, lint, format, types, audit, build and diff clean. No production graph activation or bundle delta. Next B05.

B05 pending → active. Check counter and total monotonicity against the quality Git base.

B05 active → done. Wired validation into every quality run before pruning using the existing CI QUALITY_BASE. Verified real pre-graph bb8a159 and HEAD, counter/total regression, missing and invalid data tests. 563 watchdog tests, lint, format, audit, types, quality (493 known), build with unchanged entry and diff passed. Next B06.

B06 pending → active. Remove parser-to-component runtime edges.

B06 active → done. Injected lazy prompt adapter at startup and moved asynchronous OCR rendering and disposal into the reader. Pruned all three Q402 edges. 490 known, 32 focused and 564 full watchdog tests, audit, lint, formatting, types, quality, build, analysis and diff passed. Entry 283.62/81.00 kB. Chromium offline all 11 passed. Firefox automation via filechooser timed out before TXT preview. Offline drop and synthetic input change both opened the dialog and rendered Hello in en/ru at both sizes with no console or request errors. Native picker remains unverified there. Closed browsers and servers. Next S01.

S01 pending → active. Extend the transaction with generation, state and cancellation guards.

S01 active → done. Guarded the existing cloud publication transaction with local generation, edition fields, downgrade and abort checks plus optional state comparison. Eleven focused storage cases and 83 cloud/sync cases passed, 575 total. Quality 490 known, reduced db size allowance to 1138, lint, format, types, audit, build, analysis and diff passed. Entry 284.43/81.37 kB. Local reparse and cloud remapping callers still need staging integration. Next S02.

S02 pending → active. Separate owned and borrowed source lifetimes and give staged jobs a stable private key before member selection.

S02 active → done. Cloud jobs now use a preallocated hidden ID even inside ZIP. Covered borrowed and owned bytes, double discard, abandoned partial rows and live lock exclusion. Recovery deliberately skips unverifiable abandoned jobs on platforms lacking Web Locks. 578 watchdog tests, quality 489 known with three reduced allowances and one removal, lint, format, types, audit, build, analysis and diff passed. Entry 285.85/81.85 kB. Next S03.

S03 pending → active. Verify staged writes and cancellation on the worker and direct routes.

S03 active → pending → active → done. Worker cancellation by job ID and direct abort checks for staged ingestion, bounded FB2 write draining, delayed final progress and tests for two jobs, fallback and rollback. First full run alongside builds missed a mobile scroll offset in reader.test.ts. Isolated case and full watchdog rerun passed without edits (582). Quality 488 known, four lowered allowances and one removed, lint, format, audit, types, build, analysis, 11 Chromium offline cases and diff passed. Entry 286.12/81.97 kB. Next S04, prepare bounded state remapping before publication.

S04 pending → active. Prepare compact anchor and bookmark mappings from staged records with a bounded cursor.

S04 active → pending → active → done. Fixed the initial cloud regression by keeping bookmarks at unchanged locations intact. Shared bounded position mapping covers reused IDs, cold EPUB, received positions and shorter scans. Targeted 87 and full 586 tests passed. Quality 483 known, lint, formatting, types, audit, both builds, 11 Chromium offline cases and diff passed. Entry 286.46/81.99 kB. Next S05.

S05 pending → active. Replace the private TXT swap with guarded publication and verify independent decoder selection.

S05 active → pending → active → done. Removed private TXT swap, resolved complexity gate by separating destination selection and added commit-time progress and decoder guards. ZIP upgrade, fingerprint boundaries, cancellation, concurrent choice, cross-segment anchors and existing tests passed (590). Quality 482 known, lint, format, types, audit, builds, Chromium offline 11, Firefox synthetic TXT input both locales and sizes, diff passed. Entry 286.71/82.06 kB. Next S06.

S06 pending → active. Stage local and cached editions across formats and protect independent ZIP owners.

S06 active → pending → active → done. All local formats publish from private stages, cached refresh checks the caller edition, stream writes never replay, ZIP owners survive quota recovery and cancellation. Preserved cloud single-member rename fallback after a failing WebDAV test. Isolated remote validator tests to stay under the existing file ceiling. 593 tests passed, quality 480 known, lint, format, types, audit, builds, Chromium offline 11, Firefox synthetic input both locales/sizes and diff passed. Entry 287.32/82.43 kB. Next S07.

S07 pending → active. Guard deferred chapter, footnote and image writes using the edition captured at request time.

S07 active → done. Tiny EPUB requests and prefetch keys carry generation. Guarded image writes and chapter/notes publication reject delayed work after upgrade, same-version repair and eviction. 22 targeted and 596 full tests passed. Quality 480 known with lower file allowances, lint, format, types, audit, builds, Chromium offline 11, Firefox synthetic TXT both locales/sizes and diff passed. Entry 287.46/82.43 kB. Next S08.

S08 pending → active. Capture state before cloud transfer, prepare against staged output and commit atomically across cloud callers.

S08 active → pending → active. Independent review found late account checks on first open and upload, stale identity and update events during sync and missing validator coverage. Recheck account and edition at publication and delivery, then rerun targeted and full gates. Initial quality snapshot at 891d10b has 480 known findings.

S08 active → pending → active → done. Fixed rollback rejection and account changes across resumable transfers and cover writes. Independent recheck cleared remaining issues. Shared staged publication for first open, refresh, upload and pull, atomic reading state and edition-checked PDF password. 117 targeted and 605 full tests passed. Quality 469 known, reductions only, lint, format, audit, types, builds and diff passed. Entry 291.54/83.70 kB, lazy parsers intact. Offline Chromium 11 and Firefox TXT both locales/sizes passed after Firefox sandbox retry. Next S09.

S09 pending → active. Verify cache-only downloads, archive targeting and preserved history after S08.

S09 active → pending. Independent review identified interrupted borrowed ZIP cleanup, stale picker targets, renamed archive member mismatch and side effects from cold progress lookup.

S09 pending → active. Fix those cases and verify account isolation, atomic state and archive cleanup before re-review.

S09 active → pending. Re-review found a key collision when a renamed ZIP member and its old name return together, and concurrent deletion of matched progress during cache hydration.

S09 pending → active. Verify distinct member keys and in-transaction history validation for single, folder and picker paths.

S09 active → done. Guarded single and folder cache-only imports, account-bound queues, archive selection and cleanup. Review cleared key collisions and history races, 106 targeted and 10 independent tests passed. Mobile scroll test failed twice under load, passed isolated (51) and all 616 passed via watchdog with four workers. Quality 467 known, lint, formatting, audit, types, builds and diff passed. Entry 292.15/83.90 kB. Chromium offline 11 and Firefox synthetic TXT both locales/sizes passed. Next S10.

S10 pending → active. Unify refresh decisions and guard reader saves while keeping production version 5.

S10 active → pending. Review identified overlapping sync and reader refresh, stale rendered chapters, stale sync callers and missing raw or stalled provider cases.

S10 pending → active. Join source checks, limit the probe and invalidate previous reader content on edition switch. Recheck live versions and availability.

S10 active → pending. Final review caught a missed edition notification between a source timeout and reader subscription.

S10 pending → active. Reconcile the live edition after subscription and test late publication.

S10 active → done. Live version, chapter and encoding checks share one guarded refresh at v5. Reader joins source checks, bounds the wait, reconciles after subscription and rejects old saves. Independent review cleared timeout and shorter book cases. 72 focused and 635 full tests passed with four workers. Quality 464 known, lint, format, audit, types, builds and diff passed. Entry 295.20/84.88 kB. Chromium offline 11 and Firefox TXT both locales/sizes passed. Next S11.

S11 pending → active. Distinguish permanent and transient DjVu outline outcomes while retaining the v5 compatibility path.

S11 active → pending. Review found a cloud fallback gap after optional outline errors and loss of usable destinations in truncated bundles.

S11 pending → active. Protect existing scans and recover complete outline records within available bytes.

S11 active → pending → active → done. Recovered numeric and named destinations from truncated optional structures, guarded v5 refresh on transient failure and verified missing-raw recovery. Fixed eager cloud fallback after a 306.67 kB warning. Independent review and 54 focused, 644 full tests passed. Quality 464 known, two allowances reduced, lint, format, audit, types, builds, 11 offline Chromium cases and diff passed. Entry 295.47/84.98 kB. Next S12.

S12 pending → active. Activate version graph across consumers and migrate DjVu outlines from v5 to v6.

S12 active → pending. Review found incomplete recovery for missing cloud bytes, sparse TOC slots accepted by array validation and an outdated guide anchor.

S12 pending → active. Keep unversioned recovery limited to unavailable raw bytes and compatible versions. Test sparse outlines and fresh production imports.

S12 active → done. Activated the graph and exact DjVu v5 → v6 migration. Review cleared missing-raw recovery and sparse TOC cases. 114 targeted, 656 full, quality 464 known, reductions only, lint, format, types, audit, builds and diff passed. Entry 297.67/85.61 kB. Production Chromium offline IDB after import and reload verified 7 formats at 5, DjVu at 6, all 3 ZIP inputs at 5, no legacy flag or request errors. Next F01.

F01 pending → active. Introduce the shared parser lifecycle and bounded writes using TXT first.

F01 active → pending. Review identified late cancellation on direct compatibility imports and refresh tests still observing the old method.

F01 pending → active. Separate direct and staged cancellation behavior and check actual parse calls in refresh tests.

F01 active → done. AbstractBookParser and per-job bounded writer adopted by TXT. Staged jobs accept cancellation, direct compatibility calls stay unchanged. Review passed after correcting refresh spies. 77 focused and 660 full tests, lint, format, types, audit, quality 463 known, builds, diff and 11 Chromium offline version checks passed. TXT remains lazy, entry 297.67/85.62 kB. Next F02.

F02 pending → active. Split TXT decoder, encoding choice and anchor responsibilities before moving the format and tests.

F02 active → done. Moved TXT and split scoring, choices and anchor grouping. Decoder corpus 38/38, targeted 108 and full 660 passed, independent review clear. Quality 459 known and 35 direct parser files, types, audit, lint, format, links, builds, diff and Chromium offline 11 passed. Entry 297.67/85.62 kB. Next F03.

F03 pending → active. Adopt a common legacy Word template and bounded builder in DOC and RTF without changing saved output.

F03 active → done. Shared one-read DOC/RTF template and bounded builder preserve IDs, details and assets. Review added cancellation checkpoint and rollback test. 50 focused and 663 full tests passed. Quality 456 known, audit, types, lint, format, links, builds, diff and offline Chromium 11 passed. Lazy Word chunk, entry 297.67/85.62 kB. Next F04.

F04 pending → active. Separate compound streams, DOC properties, runs and fields with output parity.

F04 active → done. DOC compound traversal, properties, fields, pieces, images and runs split. Independent review clear, 11 focused tests and parity against fb01ffe passed. Merged Dependabot d08076b separately in 803e041 preserving local manifest. With updated Node types and iconv-lite, 665 full tests, 38/38 encodings, quality 447 known, lint, format, types, audit, builds, diff, links and Chromium offline 11 passed. Entry 297.67/85.62 kB. Next F05.

F05 pending → active. Separate RTF groups, destinations, controls and pictures and move legacy format tests.

F05 active → done. RTF groups, controls, text and bounded pictures separated. Independent review matched 10,000 synthetic cases against HEAD. 18 focused, 672 full, quality 445 known, lint, types, audit, format, builds, links, diff and Chromium offline 11 passed. Entry 297.67/85.61 kB. F04 already removed the test parameter violation. Next F06.

F06 pending → active. Share fixed-page session lifecycle across PDF and DjVu, preserving range reads, password retries, OCR and worker URLs.

F06 active → pending. Review identified indefinite PDF password or metadata waits on cancellation and an unbounded outline traversal.

F06 pending → active. Bound PDF outline work, validate page counts early and cover cancellation after load and during prompts.

F06 active → done. Shared fixed-page lifecycle, bounded outlines and cancellable sessions. Local credential storage remains shared with sync, PDF-specific errors moved to fixedPage. Review cleared. 81 targeted passed. Existing mobile scroll assertion failed under concurrent gates, full standalone rerun passed 680. Quality 443 known, types, audit, lint, formatting, links, builds, diff, 11 Chromium offline checks, Firefox TXT both locales/sizes and encrypted PDF cancel, repeated incorrect password, correct retry and reopen in both browsers passed. Entry 297.71/85.65 kB, separate workers and DjVu WASM. Next F07.

F07 pending → active. Share XML names, attribute, prolog and metadata rules between catalog and cover paths.

F07 active → pending. Review reproduced a long XML declaration with lost Windows-1251 detection and a BOM obscuring an unsupported DOCX encoding.

F07 pending → active. Retain partial declaration detection and strict DOCX label rejection. Verify cover-only early exits.

F07 active → done. Shared XML probe, attributes and catalog/cover collectors. Review confirmed strict DOCX and truncated declaration fixes and single-pull cover cancellation. 41 focused and 692 full tests passed. Quality 429 known, clones removed, types, audit, lint, formatting, links, builds, diff and offline Chromium 11 passed. Entry 297.83/85.71 kB. Next F08.

F08 pending → active. Share ZIP lifetime and path primitives while retaining format-specific resolution and archive policies.

F08 active → pending. Review reproduced missing EPUB package lookup after decoding encoded slash or backslash paths.

F08 pending → active. Restore post-decode path normalization and cover encoded container paths with real ZIP entries.

F08 active → done. Scoped ZIP access with exact DOCX, permissive EPUB and separate outer archive policies. Review verified encoded separator lookup. 75 targeted, 695 full tests, audit, quality 424 known, types, lint, format, links, builds, diff and 11 Chromium offline checks passed. Entry 297.86/85.72 kB. Next F09.

F09 pending → active. Separate tolerant XML tokenization, FB2 attributes, description and binary handlers before moving the parser.

F09 active → pending. Review reproduced a date truncated when its CDATA spans stream chunks.

F09 pending → active. Accumulate split date text while retaining attribute priority, review entity and malformed closing-tag boundaries and repeat checks.

F09 active → done. Separated tolerant XML, binary, notes and description handling. Review confirmed date priority at every split. Recovery caps incomplete entities at 64 characters and malformed closing scans at 512. Extremely padded references beyond the carry limit remain an edge case. 38 focused and 702 full tests, quality 416 known, types, audit, lint, format, links, builds, diff and Chromium offline 11 passed. 9,136,024-byte FB2 reopened offline at chapter 300 via TOC. Entry 297.86/85.72 kB. Next F10.

F10 pending → active. Finish FB2 template adoption, section, inline and TOC composition with bounded queued writes.

F10 active → done. FB2 template and bounded XML checkpoints preserve nested titles, chapter markers and rollback. Review verified serial awaits, documented the tokenizer contract. 37 focused and 705 full tests, quality 405 known with 28 parser findings, types, audit, lint, formatting, builds, links, diff and Chromium offline 11 passed. 9,136,024-byte FB2 reopened to chapter 300 from TOC offline. Entry 297.86/85.73 kB. Next F11.

F11 pending → active. Separate EPUB package, spine, navigation and cover parsing and adopt the shared template.

F11 active → done. EPUB initial template, package, navigation, spine and cover separated. Missing navigation falls back to spine. Empty or entirely non-linear spine is rejected instead of saving zero chapters. Previous reader could not load those chapters. Independent review, 105 targeted, 710 full tests, quality 400 known, types, audit, lint, formatting, links, builds, diff, 11 Chromium offline checks passed. 302 MB EPUB without navigation reopened with 2 of 96 chapters and images materialized. Entry 297.88/85.74 kB. Next F12.

F12 pending → active. Separate EPUB sanitizer, deferred chapter loading and search with guarded individual assets.

F12 active → pending. Review found cancellation did not reach extraction of an outer ZIP member and some existing sanitizer checks had lost coverage.

F12 pending → active. Propagate search cancellation through the outer archive and restore name anchors, heuristic notes and SVG href tests. Preserve inherited output for xml:id-only asides and external #note fragments.

F12 active → done. Separated sanitizer, chapter and search paths, preserved guarded sequential asset writes and propagated cancellation through both archive layers. Re-review clear. 88 focused and 714 full tests, quality 395 known, types, audit, lint, formatting, links, builds, diff, 11 Chromium offline checks and 302 MB EPUB with only two of 96 chapters and images materialized passed. Entry 297.94/85.75 kB. Next F13.

F13 pending → active. Decompose DOCX XML event handlers, styles, lists and rendering while preserving namespace and link rules.

F13 active → done. Separated DOCX document events, rendering, styles, numbering and link resolution. Review cleared code and clarified thresholds between blocks. Six targeted, 715 full tests passed. 11 MB DOCX and TXT retained end text in 267 and 276 chapters before and after. Quality 387 known including 10 parser findings, types, audit, lint, format, links, builds, diff and 11 Chromium offline checks passed. Entry 297.94/85.76 kB. Next F14.

F14 pending → active. Adopt the shared parser lifecycle for DOCX, enforce streaming limits and resolve forward links against staged chapters.

F14 active → done. DOCX adopts shared parser and ZIP helpers with strict decoding, 32 KiB feeds and staged link rewrites. Review verified rollback after eight persisted chapters, image limits and cleanup. 16 DOCX and 725 full tests, quality unchanged 387 known, types, lint, format, audit, links, builds, diff, 11 offline Chromium cases and large DOCX/TXT checks passed. Entry 297.94/85.75 kB. Next F15.

F15 pending → active. Complete import and refresh extraction, retire transitional parser paths and verify worker, fallback and dedicated execution.

F15 active → pending. Review found an incorrect AlReader bridge path and remaining conditional use of the transitional parser method.

F15 pending → active. Verify the bridge bundle independently and require staged parse support across registered formats.

F15 active → done. Split worker transport, prompts, import and refresh. Verified required staged parse and Node AlReader bridge with generated FB2 and EPUB. 80 focused, 728 full tests, quality 384 known, types, audit, lint, format, builds, links, diff, offline Chromium 11 and no-worker 9, encrypted PDF in both browsers, Firefox TXT both locales and sizes passed. Entry 291.91/83.80 kB. Next F16.

F16 pending → active. Split remaining parser suites and verify all scoped findings and lazy boundaries.

F16 active → done. Split integration suites, shared database cleanup and verified all eight lazy loaders. Independent review confirmed assertion parity. Primary and related paths now 0 of 113, including storage clone. Removed 8 allowances and lowered 1. Quality 376 known, no regressions. Focused 321 passed on retry after known scroll timing failure, all five local FB2 cases ran. Full 732, audit, lint, format, types, links, diff, both builds and 11 offline checks passed, entry 291.91/83.80 kB. Next V01.

V01 pending → active. Verify architecture, migration and extension instructions across owning guides.

V01 active → pending. Review identified overly broad rollback and reader wait descriptions.

V01 pending → active. Qualify downgrade protection, uncached EPUB chapters and pending refresh behavior.

V01 active → done. Verified hierarchy, composition, counter examples, migration, rollback and extension checklist across five guides. Independent review confirmed corrected refresh timing and downgrade protection. Relative links, heading anchors and diff passed. Next V02.

V02 pending → active. Repeat the production offline matrix, benchmarks, large file probes and full gates.

#### V02 production evidence

- Watchdog 732/732 passed with four workers. Quality 376 known, seven advisories, zero new, worse or baseline errors. Lint, formatting, types, audit (zero vulnerabilities), both builds and diff passed. Entry 291.91/83.80 kB raw/gzip against B01 286.12/81.62 and limits 300/100. Precache 292 entries, previously 263.
- Installed the service worker and verified manifest and cached shell under /folio/ in fresh browser contexts. Disconnected after activation and reloaded under worker control. Firefox and Chromium each passed 44 import and reopen cases across en-US and ru-RU at 390 × 844 and 1280 × 800. The first run ended during Chromium after Firefox finished. Repeated all Chromium cases separately. Ignored logs in test-results/v02matrix-full.log (Firefox) and v02matrix-chromium.log. This covers browser installation of the shell only. Native OS installation and physical Android remain untested.
- Precache includes lazy chunks. Offline library traces showed no format parser or worker startup. Worker resource timings, page responses and rendered content confirmed FB2, EPUB, TXT, DOCX, DOC and RTF each used the shared worker with only the selected format handler. ZIP FB2, EPUB and TXT also loaded the archive handler. All nine cached reopens avoided the parser worker. PDF and DjVu used their respective dedicated workers again on reopen. DjVu loaded its WASM. Verified offline bytes against build hashes for DjVu WASM and representatives of PDF.js CMaps, fonts, ICC and WASM via explicit fetches. The PDF sample did not need all those assets for rendering.
- No application request failures or console errors. Firefox logged eight PDF microtask ordering warnings and 40 blocked service worker update checks. No offline application fetch reached the server. Both browsers recovered page 2 of an encrypted PDF after cancellation, two wrong passwords and a successful entry. Passwords stayed out of book metadata. Both recovered FB2 chapter 300. Initial navigation probes timed out. The PDF probe reloaded before persistence. Both repeats explicitly awaited the saved IndexedDB anchor. Chromium used 9,136,024 bytes of FB2, Firefox 454,024.
- Chromium fixed-page source probes used generated scans. A 48-page 113,267,506-byte PDF read 6,312,754 bytes on open and 10,769,202 total through rendering first and last pages. A 125,829,478-byte bundled DjVu with blank pages and skipped padding read 197,342 bytes including outline, first and last page and OCR. Neither decoder read the whole source. An optional Firefox scan probe exited before navigation. DOC and RTF still buffer input once. The legacy Word builder and parser tests check buffer identity and read counts.

- The Chromium probe in test-results/v02scan-text.cjs observed file streams into OPFS in chunks up to 2 MiB and no whole-source array buffers. TXT streamed 11,216,011 bytes into 276 chapters. FB2 used 64 KiB decoder inputs. DOCX streamed 11,144,157 bytes of XML in 341 decoder inputs up to 32 KiB for 267 chapters. TXT and DOCX retained the final marker. The generated 302,190,382-byte EPUB without navigation used 91,925 bytes of parser reads at import and another 6,450,626 for two chapters and two images. Offline reopen confirmed two of 96 chapters materialized and a decoded 1024-pixel image.

#### V02 paired performance

Rebuilt B01 at e57ccf6 in an ignored directory with the current dependency installation. The two changed dev dependencies were shared. An initial timing server served .mjs with the wrong MIME type, invalidating its PDF runs. Replaced that series with six pairs per case, alternating build order per format in Chromium 159 on the same computer. All 132 offline trials passed. See local test-results/v02bench-module.cjs and v02bench-final.jsonl. Each column gives B01 → current medians. Cold is selection to first block or canvas and warm is reload to the same target. Wall timings include Playwright polling. DOM marks measure file input change or navigation start to insertion, before final paint. Heap is sampled peak page JS in MiB at 10 ms intervals, excluding workers and native memory.

| Case | Cold wall ms | Warm wall ms | Cold DOM ms | Warm DOM ms | Cold heap | Warm heap |
| --- | --- | --- | --- | --- | --- | --- |
| FB2 | 132 → 179 | 95 → 95 | 80 → 80 | 53 → 47 | 6.7 → 6.9 | 8.6 → 9.0 |
| EPUB | 179 → 180 | 95 → 96 | 83 → 104 | 48 → 48 | 6.8 → 6.9 | 8.7 → 8.8 |
| TXT | 189 → 189 | 95 → 94 | 180 → 180 | 52 → 53 | 6.9 → 7.0 | 8.7 → 8.9 |
| DOCX | 180 → 181 | 95 → 95 | 80 → 96 | 47 → 46 | 6.7 → 6.9 | 8.8 → 9.0 |
| DOC | 179 → 179 | 95 → 96 | 80 → 81 | 53 → 48 | 7.1 → 7.2 | 8.7 → 9.0 |
| RTF | 180 → 179 | 93 → 93 | 80 → 81 | 48 → 48 | 6.7 → 6.8 | 8.9 → 9.1 |
| PDF | 282 → 282 | 196 → 198 | 225 → 242 | 127 → 141 | 8.3 → 8.4 | 11.7 → 11.8 |
| DjVu | 182 → 180 | 146 → 98 | 114 → 113 | 90 → 82 | 6.8 → 7.1 | 8.8 → 9.0 |
| ZIP FB2 | 179 → 180 | 93 → 95 | 80 → 97 | 47 → 47 | 6.8 → 6.9 | 8.6 → 8.8 |
| ZIP EPUB | 182 → 181 | 95 → 95 | 104 → 105 | 46 → 54 | 6.9 → 7.0 | 8.7 → 8.8 |
| ZIP TXT | 188 → 159 | 95 → 95 | 180 → 147 | 53 → 52 | 6.9 → 7.1 | 8.7 → 8.9 |

The FB2 wall jump disappears at DOM insertion. EPUB and DOCX have repeatable cold overhead on tiny files in both series. EPUB worker traces show 15 resources versus eight. The chapter request now loads its own four resources late, after staged import. DOCX loads nine versus six, with last response at 9–11 ms versus 8–9 ms. ZIP FB2 loads ten versus seven. PDF and ZIP FB2 also had cold shifts of about 17 ms with some faster pairs. PDF now loads separate session and abstract parser modules. PDF warm ranges overlap (125–157 versus 129–157 ms). Extra requests alone do not explain all timing differences. Retain lazy separation and guarded publication with these measured costs. Page heap medians increased by at most 0.4 MiB. These synthetic timings do not predict low-end device latency.

V02 active → done. Independent review reproduced all benchmark medians and verified the 88 reopen traces. Browser launchers reported shutdown, probe ports 4186–4189, 4191, 4192 and 4194 had no listeners, and the temporary build junction was removed. Fresh report confirms zero scoped findings. GitHub master d08076b is an ancestor of local HEAD. All 40 parser cards are done. No release or push. Physical Android and authorized provider field checks remain separate.

## Completed Work

### Delegation rules

Goal: make the lead coordinate substantial work, keep model selection in personal Codex settings and preserve the interrupted parser handoff. Only D1 and D2 run in parallel. The lead owns this log.

| ID | Needs | State | Scope and acceptance |
| --- | --- | --- | --- |
| D1 | — | done | Read this plan in a fresh reviewer context and report missing requirements. |
| D2 | — | done | Independently review this plan for conflicts and sequencing. |
| D3 | D1, D2 | done | Check role routing in personal Codex settings and the parser session's delegation metadata. Explain confirmed causes and limits. |
| D4 | D3 | done | Clarify plan and code review in the personal reviewer profile. Verify role models, efforts and fallback without unrelated changes. |
| D5 | D4 | done | Update `AGENTS.md` with provider-neutral, explicit delegation, concise handoffs, independent reviews and a small-edit exception. |
| D6 | D5 | done | Check the diff, links, role configuration and parser handoff. Commit only the delegation documentation and advise how to resume. |

D1/D2 pending → active → done. Baseline `d7fb9e7` with existing uncommitted S08 activation. D1 requested explicit lead, explorer, worker, reviewer and default routing, verified against requested settings. D2 confirmed ordering and requested separate checks of on-disk settings and live roles, and selective staging to preserve both S08 hunks. S08 remains paused.
D3 pending → active → done. Four plan review calls selected explorer without model overrides. No worker or reviewer calls found. Personal role settings matched the request.
D4 pending → active → done. Verified personal TOML settings and extended reviewer guidance without changing models or effort.
D5 pending → active → done. Explicit delegation now applies to serial cards too. Reviewers get fresh context.
D6 pending → active → done. Fresh CLI prompt loaded the new rules. Independent diff review, TOML checks, three links, size (4,945 bytes) and diff checks passed. No open delegation tasks. Resume parser S08 in a fresh session with the existing working tree.

### Architecture checks and incremental cleanup

Goal: implement the proposed checks and a workflow for raising standards, diagnosing debt, planning and executing fixes later. Baseline a88e853 clean. Development tooling only, no reader refactor. Only A1/A2 run in parallel.

| ID | Depends on | State | Scope and acceptance |
| --- | --- | --- | --- |
| A0 | — | done | PROGRESS.md records goal, baseline, sequence and acceptance. |
| A1 | A0 | done | Independently review this plan for completeness, report gaps read-only. |
| A2 | A0 | done | Independently review this plan for consistency, report conflicts read-only. |
| A3 | A1, A2 | done | package files, scripts/quality and tool configs. Scan app, tests, scripts and configs. Report file, folder, function, parameters, nesting, classic complexity and mean, token and normalized AST clones, cycles, layer violations and unused code/dependencies. Use existing TS/Oxlint plus jscpd, dependency-cruiser and Knip or equivalent if incompatible. Verify real findings, deterministic paths, scope and tool errors. |
| A4 | A3 | done | scripts/quality, package scripts, vitest.config.ts, quality-baseline.json. Aggregate and focused commands, full text and JSON with locations, metrics and remedies. Reject new or worse debt, stale allowances and raised baseline against Git base. Safe reductions only. Watchdog regression tests and real negative probes. |
| A5 | A4 | done | Pages CI, AGENTS.md, README, docs/quality.md and PROGRESS.md. Gate PRs and builds, document limits and staged task examples. Verify clean install, audit, quality, lint, formatting, types, watchdog, production budget, links and diff. Record remaining debt and commit. |

A0 done. A1/A2 pending → active. Next resolve both reviews before implementation.
A1/A2 active → done. Both asked to record exact acceptance. A3 code/test/CSS nonblank noncomment lines 500/1000/700, direct files 15, function/test callback lines 100/150, complexity 15 and non-test mean 6, depth 4, parameters 6. Token clones 8 lines / 70 tokens, AST clones, cycles and unused findings. A4 block new and increased over-limit values, require lowering/removal after improvements, compare to HEAD locally and explicit base in CI, fail unavailable refs and allow initial adoption. Version JSON schema. A5 document separate prompts for tightening, triage, planning and execution. A3 pending → active for analyzers.
A3 active → done. Exact pinned development tools, npm audit zero. Verified Oxlint peak 137, four overfull directories and oversized CSS, AST matches including handleClick and getAttrIgnoreCase, token and similarity reports, runtime cycles and Knip findings. Analyzer failures propagate. A4 pending → active for CLI, baseline and watchdog tests.
A4 active → done. 513 allowances, 7 review suggestions, no new diagnostics. Eight focused watchdog tests passed. An ephemeral oversized function produced Q101/103/104/201/403, failed the gate and failed pruning without altering the baseline. Strict mode exited 1 on existing debt. Nested script line endings pinned for Windows. A5 pending → active to wire CI, guide and verify clean tree.

A5 active → done. Clean strict install, zero audit findings, lint, formatting, typecheck, quality including all four focused JSON reports and unchanged prune, 526 watchdog tests and production build passed. Startup unchanged at 286.12 kB / 81.62 kB gzip. Relative links and diff checked. No shipped changes. CI configured for the next PR or push. Next triage 174 structural, 163 complexity, 69 duplicate and 107 dependency findings, plus 7 similarity suggestions. See the [quality workflow](docs/quality.md). Counts include overlapping findings.

### Development quality checks

Goal: add complementary, repeatable checks and fix their findings without changing reader behavior. Clean baseline 1d41fce. Keep strict tsc, watchdog, Dependabot and bundle budget. Only Q1 and Q2 run in parallel.

| ID | Depends on | State | Scope and acceptance |
| --- | --- | --- | --- |
| Q0 | — | done | PROGRESS.md records baseline, choices, dependencies and verification. |
| Q1 | Q0 | done | Read this plan independently for completeness and report gaps. |
| Q2 | Q0 | done | Read this plan independently for consistency and report conflicts. |
| Q3 | Q1, Q2 | done | package files, tool configs, affected test setup. Install pinned dev-only Oxlint and Oxfmt, expose lint, format/write, format/check and full npm audit scripts. Resolve audit findings with compatible updates or narrowly tested overrides. Verify dependency tree, audit and watchdog compatibility. |
| Q4 | Q3 | done | src, scripts, root configs, lint/format settings. Check correctness and hook usage, fix diagnostics, add regression tests for behavior fixes, format supported code and CSS consistently. Exclude generated and personal files. Require zero warnings, idempotent formatting and check representative bad inputs. |
| Q5 | Q4 | done | Pages workflow, README and PROGRESS.md. Gate PRs and production builds, document commands and scope. Verify clean install, all checks, typecheck, watchdog, build/budget, analyze for chunk changes, links and diff. Apply repository UI/PWA checks and versioning if shipping behavior changes. Record evidence and commit verified work. |

Q0 done. Q1/Q2 pending → active. Initial npm audit reports 12 findings in dev tooling. Next resolve reviews before installation. Field checks above remain separate.
Q1/Q2 active → done. Q1 requested explicit CI triggers and audit policy. Run lint, format check and full audit on PRs and deploy builds, include tool and script paths on pushes, fail on any severity including dev, document unresolved blockers instead of suppressing. Q2 confirmed sequencing and requested owning guide updates for any behavior fix in Q4. Accepted both. Q3 pending → active for dependency and tool checks.
Q3 pending → active → pending after exposing state leakage with happy-dom storage → active → done. Isolated per-test storage and three offline WebDAV fixtures. Vitest 4.1.12, Oxlint 1.98.0, Oxfmt 0.83.0. All 517 tests clean. Two scoped overrides, npm ls valid, audit zero, HTML selector smoke passed and Workbox built 263 entries. Q4 pending → active. Next review diagnostics, including two redundant dynamic imports reported by Vite, then format separately.
Q4 active → pending on page-turn regression and incorrect error-class assertion → active → done. Preserve target revision semantics, match actual FB2 validation, stabilize translation callbacks with a locale-switch test, avoid redundant cover reads and imports. Lint and format clean on rerun, 197 formatted inputs. An ignored bad fixture failed format, hook, script URL, eval and focused-test checks. Typecheck and all 518 tests passed. Patch 0.60.2 for shipped cleanup. Q5 pending → active. Next verify clean install, CI, production assets and offline browsers.

Q5 active → done. Reviewed and pinned the esbuild 0.25.12 install script. Clean strict npm ci on Node 26, full audit zero, dependency tree and selector smoke passed. Lint, format check, typecheck, 518 watchdog tests, analysis and production build passed without diagnostics. Startup 286.12 kB / 81.62 kB gzip, 263 precache entries. Playwright Firefox and Chromium at /folio/ in en and ru, 390 × 844 and 1280 × 800, reloaded the library and opened lazy Settings offline after activation. No console or asset failures, browsers and server closed, no new browser processes left. Relative links and diff checks passed. Formatting isolated in 5a6d842. CI runs on the next push or PR. Review scoped overrides when upstream packages change.

### Local PWA update latency

Goal: isolate the reported 15 s reload-to-update after the UI series from network effects, and fix a demonstrated code bottleneck. Clean baseline `265ed76`. Only U1 and U2 run in parallel. Lead records all transitions here.

| ID | Depends on | State | Scope and acceptance |
| --- | --- | --- | --- |
| U0 | — | done | `PROGRESS.md` records baseline, plan, checks and dependencies. |
| U1 | U0 | done | Read this plan independently for completeness, report gaps. |
| U2 | U0 | done | Read this plan independently for consistency, report conflicts. |
| U3 | U1, U2 | done | Ignored `test-results/` harness and builds. Compare repeated updates 0.52.3 → 0.52.4 and 0.52.4 → 0.60.0 under the same localhost subpath, Firefox and Chromium, desktop and mobile viewports. Measure normal reload to automatic new shell, SW phases, requests, bytes and caching without WAN, then vary local response delay to separate causes. |
| U4 | U3 | done | If code contributes measurably, address identified update overhead in PWA build/worker or registration, with focused regression tests, README and patch version files. Preserve offline completeness, bounded resources, safe failed updates and subpaths. Otherwise record no change. |
| U5 | U4 | done | Recheck matched timings, failures and offline reload after activation under a subpath, browser errors, cleanup. For code run typecheck, watchdog suite, build/budget and analysis for changed chunks. Check links and diff. Record evidence, limits and handoff here, commit verified milestone. |

U0 done. U1/U2 active → done. Both reviews requested pinned builds (49026e6 / ba8454c / 26f9bf6), clean prewarmed profiles per run, normal browser caching, entry hash + library render, phase timings and changed vs reused assets. U1 also requested warm control, transfer shaping, stale tab and offline lazy loading. U2 confirmed DAG and requested explicit failure checks and limits. Adopted in U3/U5, with README owning deployment. U3 active. Next measure localhost at 390 × 844 and 1280 × 800. Physical devices and the original network remain unmeasured.
U3 active → done. Local gzip server, 600 s cache and ETags, fresh contexts prewarmed with a controlled reload. 45 vs 46 changed keys, 330 vs 359 kB including sw.js in Firefox. No 15 s delay on loopback. At +300 ms per reply Firefox took 15.53 vs 15.64 s, one asset in flight. At +60 ms and 5 Mbit/s the latter took 4.78 s Firefox / 6.09 s Chromium. Workbox 7.4.1 PrecacheController.install awaits each file. U4 active to cap parallel installation at four, retaining Workbox revision and activation handling.
U4 active → done. Injected src/sw.ts keeps the same relative sw.js URL, Workbox cache, full-shell routing and cleanup, with four install-only controllers. Globs cover all icons once. Focused watchdog test and typecheck passed. With identical 0.60.0 asset names and +300 ms, Firefox reached the new library in 5.67 s with four requests in flight and the same 217 reused keys. U5 active for full checks and failure recovery.
U5 active → done. 24 unshaped historical runs (3 per engine, size and upgrade) yielded ~1.3 s Firefox and ~2.65 s Chromium across both upgrades. Same 263 distinct URL/revision pairs with only the worker changed on 0.60.0. Local desktop +300 ms took 15.64 → 5.67 s Firefox and 16.84 → 8.02 s Chromium. Mobile viewport +60 ms at 5 Mbit/s took 4.73 → 2.40 and 6.10 → 4.04 s respectively after waiting for warm-up imports to complete to avoid a cancelled request. No errors in final runs. No specific WAN or hosting fault established.

Both engines updated two tabs from 0.60.0 to 0.60.1 at /folio/ and reopened the library and lazy Settings offline at both sizes. A forced 503 on Settings kept 0.60.0 usable offline. Servers and browsers closed, process cleanup verified. Typecheck, 517 watchdog tests, analysis and production builds passed (287.36 kB / 82.03 kB gzip startup). Links and diff checked. Ready for normal deployment.

### Repository instructions and persistent planning

Goal: shorten the English repository instructions and make plans resumable, dependency-aware and independently reviewed. Scope: `AGENTS.md` and `PROGRESS.md`. The lead records findings here. Only R1 and R2 run in parallel.

| ID | Depends on | State | Scope and acceptance |
| --- | --- | --- | --- |
| P | — | done | `PROGRESS.md` records the goal, bounded cards, dependencies, checks and next action. |
| R1 | P | done | Read `PROGRESS.md` in a fresh context and report missing requirements. |
| R2 | P | done | Independently read `PROGRESS.md` in a fresh context and report conflicts or unsafe sequencing. |
| W | R1, R2 | done | Shorten `AGENTS.md` in English. Define card fields, eligibility, blocking, rework, safe parallel scopes, fresh reviews, evidence and resumption. Resolve conflicting rules and link to guides. |
| F | W | done | Review both files' diff in a fresh context and report omissions and contradictions. |
| V | F | done | Verify both files after corrections. Record size, link and diff checks, typecheck, watchdog tests and build. |

Baseline: clean tree at `26f9bf6`. Read all 7,704 bytes of `AGENTS.md` and checked the documentation index and npm scripts.
R1 requested explicit state and review rules, now in W. R2 confirmed safe parallel reviews and requested a current handoff, final review and named checks, now in F and V.
W replaced module descriptions with the README index and added the planning workflow.
F prompted protection of active readers' inputs, clearer review scopes and separation of field checks from current work. The commit follows the plan as a repository checkpoint.
V verified 3,983 bytes, both relative links including the README anchor, card dependencies and `git diff --check`. Typecheck, full watchdog tests and production build passed (287.36 kB raw, 82.05 kB gzip startup). Documentation only. No blockers or remaining planning work.

### UI redesign and earlier milestones

Each step included tests, relevant guides, localization, version files and Firefox MCP verification.
- [x] 1. LibraryView, BookContextMenu, app.css — mobile titles
  - Typecheck, watchdog tests and build passed. Firefox MCP verified two-line titles and menu with pin action, RU/EN mobile and desktop.
- [x] 2. LibraryView — pinned history
  - Typecheck, watchdog tests and build passed. Firefox MCP verified two pinned books before a newer ordinary book in both layouts and locales.
- [x] 3. App, LibraryView — cloud exit
  - Typecheck, watchdog tests and build passed. Firefox MCP verified mock WebDAV parent navigation and one-tap library exit, RU/EN mobile and desktop.
- [x] 4. LibraryView, SettingsView, reader dialogs — safe deletion
  - Typecheck, watchdog tests and build passed. Firefox MCP verified cancel focus, Back, actual removal of one synthetic book, bookmark and reset cancellation. Full suite 506 passed.
- [x] 5. ReaderBars, ReaderView — desktop seek
  - Typecheck, watchdog tests and build passed. Firefox MCP verified desktop drag, preview and Esc, narrow screen unchanged, RU/EN.
- [x] 6. SettingsView, app.css — mobile sections
  - Typecheck, watchdog tests and build passed. Firefox MCP verified 20 mobile groups, focus restoration, RU/EN and unchanged desktop controls.
- [x] 7. SettingsView, settingsStore — draft editors
  - Typecheck, watchdog tests and build passed. Firefox MCP verified draft preview, cancel/apply, simulated delayed vertical swipe and horizontal opacity drag, RU/EN and desktop. 509 tests passed.
- [x] 8. LibraryView, storage — offline tree
  - Typecheck, watchdog tests and build passed. Firefox MCP verified mixed folders, distinct copies from two simulated WebDAV endpoints, RU/EN mobile and desktop. Production offline reload verified in step 10.
- [x] 9. LibraryView, cloudBookLoader, storage — cache-only history
  - Typecheck, watchdog tests and build passed. Firefox MCP verified mock FB2 download, cache visibility before first read and Recent after first read, RU/EN mobile and desktop. Full suite 512 passed.
- [x] 10. CloudBrowserView, cloudBookLoader — folder queue
  - Typecheck, watchdog tests and build passed. Firefox MCP verified RU/EN mobile and desktop, simulated WebDAV (6 FB2, nested scope, repeat and no new history). After removing mock request interception, production /folio/ reloaded offline with preview server stopped and opened first and last books. 516 tests in 45 files, build:analyze and build passed, startup 287.36 kB raw / 82.05 kB gzip. Browser and servers closed.

- [x] Record approved choices and library navigation additions without shipping UI changes.
  - [x] `docs/ui-redesign.md` — pinned history ordering and one-tap return from cloud browsing.
  - [x] `PROGRESS.md` — record checks and handoff.
  - Documentation only. Typecheck, 503 tests in 44 files, production build (276.15 kB raw, 78.63 kB gzip startup) and diff checks passed.
  - Proposed cloud navigation reuses the Menu slot for Library. Await explicit implementation request before step 1.

- [x] Revise the UI plan after the first design review. No implementation requested.
  - [x] `docs/ui-redesign.md` — record approved library choices, offline folders, mobile-only settings and gesture research.
  - [x] `PROGRESS.md` — record checks and remaining design choices.
  - Typecheck, 503 tests in 44 files, production build (276.15 kB raw, 78.63 kB gzip startup), relative links and diff checks passed. Gesture behavior still needs device testing during implementation.
  - Mixed-source folders, numeric controls and button order accepted. Desktop settings stay as-is.

- [x] Plan the library, offline downloads, desktop navigation and settings redesign.
  - [x] `PROGRESS.md` — check the baseline and preserve completed work.
  - [x] [UI redesign proposal](docs/ui-redesign.md) — document feasibility, proposed commits, acceptance checks and decisions.
  - [x] `PROGRESS.md` — record verification and the approval handoff.
  - Documentation only. Typecheck, 503 tests in 44 files, production build (276.15 kB raw, 78.63 kB gzip startup), proposal links and diff checks passed. No UI changes to exercise in a browser.
  - Initial proposal submitted for review. Wait for explicit implementation instructions before starting step 1.

- [x] Preserve the previous payload until a replacement parses and retain valid reading state.
  - [x] `src/sync/cloudBookLoader.ts`, parser and storage helpers — stage downloads and preserve archive selection.
  - [x] `src/components/LibraryView.tsx` — separate WebDAV hosts and ZIP members, prefer verified editions.
  - [x] `src/sync/{syncEngine,localHistory}.ts` — retry, distinguish edition progress, resolve text anchors and commit duplicate cleanup atomically.
  - [x] PDF parser, viewer and `vite.config.ts` — validate passwords before storage, allow retries, ship notices.
  - [x] `src/storage/cacheManager.ts`, parser worker and download helpers — protect active replacements and retry after each LRU eviction.
  - [x] Regression tests, guides, version, browser checks, typecheck and production build.
  - Verified 503 tests in 44 files through the watchdog, typecheck, build:analyze and production build (276.15 kB raw, 78.63 kB gzip startup). Confirmed PDF.js notices in dist.
  - Firefox at /folio/ with synthetic history showed four distinct rows for two WebDAV hosts and two ZIP members. EN and RU, 1280 × 800 online and 390 × 844 offline after activation, no overflow, console errors or failed assets. Closed preview and browser. Provider, quota and encrypted PDF failures exercised with test doubles. No live cloud changes.

- [x] Grouped duplicate row prefers the synced-edition copy (`0.52.3`): user report — after visual grouping the row still showed the old edition's size (213.7 KB) until opening it refreshed that record to 226.3 KB. Cause: the grouped row's display fields come from the newest-by-`lastReadAt` copy, which may be the old edition record. Fix: carry the matched synced entry's hash on each history item (`syncedContentHash`) and, during dedupe merge, adopt `fileSize`/`localBook` from the copy whose `contentHash` equals that target hash (opening the row then opens the current edition directly, no redundant re-download into the stale record).
  - [x] `src/components/LibraryView.tsx` — `syncedContentHash` + merge preference.
  - [x] `src/components/LibraryView.test.ts` — regression: newest copy is the old edition, row shows synced edition size.
  - [x] `docs/reader.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — contract, patch bump, checks.

- [x] Duplicate recent entries for one cloud book (`0.52.2`): user screenshots (0.51.0) show two cached rows for the same WebDAV `.fb2.zip` member under legacy `user@webdav:` and new `user@host` identities, different editions/hashes, both at the correct place. Causes: (1) `getCloudBookCacheLocation` probes only the outer zip path, never the stored `outer::member` virtual path, so a re-download creates a second record instead of refreshing in place; (2) Recent grouping keys by `contentHash` first, so different editions never collapse. Fix without touching sync semantics: (a) cache-location fallback scan for the single account-compatible `::member` record; (b) Recent grouping union (hash OR `bookId` OR canonical provider+path+member with account-compatible label); (c) absorption in the sync engine on pull cycles — when local records share a `bookId` and canonical path, the winner's hash equals the received index entry, its payload exists, and the loser's anchor chapter resolves in the winner, merge pin/bookmarks into the winner and delete the loser record/payload/state; the shared index entry is never tombstoned.
  - [x] `src/sync/cloudBookLoader.ts` — zip-member cache-location fallback.
  - [x] `src/components/LibraryView.tsx` — canonical grouping union.
  - [x] `src/sync/syncEngine.ts` — same-bookId duplicate absorption after pull.
  - [x] Tests — `cloudBookLoader.test.ts`, `LibraryView.test.ts`, `syncEngine.test.ts`.
  - [x] `docs/cloud-sync.md`, `docs/reader.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — contracts, patch bump, checks.

- [x] Sync sweep filters by received index hashes (`0.52.1`): user refinement — do not probe the server for every cached book; only books whose entry in the just-received `progress-index` has a different `contentHash` than the cached copy (matched by `syncBookId`, then `sourceUri`, then identity match) are probed/downloaded. Use the pre-merge remote entries returned by `mergeHistory` (the merged index can keep the local hash when local progress wins a conflict). Unchanged-hash cached books cost zero provider requests; external server replacements not reflected in the index are still caught by the open-time probes.
  - [x] `src/sync/syncEngine.ts` — return remote entries from `mergeHistory`; filter sweep by hash/size.
  - [x] `src/sync/syncEngine.test.ts` — seed remote index; assert unchanged cached book is not probed, changed one is downloaded, history-only skipped.
  - [x] `docs/cloud-sync.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — contract, patch bump, checks.

- [x] Sync downloads changed versions of all cached books (`0.52.0`): user decision — after sync pulls progress, download new versions for every locally cached cloud book (pinned or not) whose server copy changed; unchanged cached books are only probed, history-only books are not downloaded. Implementation: in `runSyncCycle` after `mergeHistory`, on forcePull cycles only (manual / visibility / startup pulls; not the opened-book pull, not dirty-only flushes from the reader, not backend-switch cycles), sequentially run the existing `checkRemoteBookUpdate` for each cached book with an OPFS payload, isolating per-book failures. Add an in-flight guard inside `checkRemoteBookUpdate` so the reader-open check and the sweep cannot download the same book concurrently. Report `updatedBooks` in `SyncCycleResult` and refresh the library when it is non-zero.
  - [x] `src/sync/syncEngine.ts` — cached-book sweep + in-flight guard + `updatedBooks`.
  - [x] `src/sync/syncEngine.test.ts` — regression: forcePull downloads only the changed cached book (pinned and unpinned), skips unchanged and history-only; plain sync does not.
  - [x] `docs/cloud-sync.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — contract, minor bump, checks.

- [x] Link spaces not stretched by justification (`0.51.2`): user report — a displayed URL wraps as `https://t.` + huge gap + `me/` (href correct, opens t.me). Cause reproduced in Firefox: the book's link *text* contains a space (`https://t. me/...`, href attribute clean); with default `text-align: justify` that sole space on a non-last line expands to fill the line, underline drawn across it. Fix: `.reader-prose a { text-justify: none; }` (verified in Firefox; harmless no-op difference in Chromium). CSS regression assertion, bump patch, run checks.
  - [x] `src/styles/app.css` — `text-justify: none` on prose anchors.
  - [x] `src/styles/themeAndAssets.test.ts` — CSS regression assertion.
  - [x] `package.json`, `package-lock.json`, `PROGRESS.md`, `docs/reader.md` — version, checks, contract note.

- [x] Paginated chapter page numbers use virtual pages like the overall status (`0.51.1`): user report — in page-by-page view the pages inside a chapter are counted by the number of rendered columns, not as in the overall status. Fix: report `getChapterVirtualPage(metrics, chapterIndex, fraction)` in `PaginatedView` (same basis as both scroll modes, the TOC `pageLength` and the overall status bar: chapter weights / `charsPerPage`); rendered column count stays only for navigation/turn bounds. Update the two tests that encoded rendered counts, bump patch, run checks.
  - [x] `src/components/reader/PaginatedView.tsx` — emit virtual page/total in `emitCurrentLocation`.
  - [x] `src/reader/chapterMetrics.ts` — refresh the `getChapterVirtualPage` comment (now shared by all modes).
  - [x] `src/reader/reader.test.ts` — regression assertions for virtual chapter pages.
  - [x] `package.json`, `package-lock.json`, `PROGRESS.md`, `docs/reader.md` — version, checks, contract note.

- [x] Encrypted PDF password prompt
  - [x] `src/parsers/pdfPassword.ts` — PasswordException code detection (1 = needed, 2 = incorrect) and device-local password storage keyed by pathHash (never synced).
  - [x] `src/parsers/pdfParser.ts` — `openPdf(blob, password)`, ingest loop: stored/supplied password first, interactive prompt with incorrect-password retry, cancel aborts.
  - [x] `src/parsers/registry.ts`, `src/parsers/ingestService.ts`, `src/parsers/parserClient.ts` — thread `pdfPassword`/`requestPdfPassword`/`pdfPasswordPort` through ingest like the encoding channel; prompt only on interactive imports.
  - [x] `src/components/PdfPasswordDialog.tsx` (+css) — imperative `promptPdfPassword` mirroring `promptTextEncoding`, plus a declarative form for PdfView.
  - [x] `src/components/reader/PdfView.tsx` — on PasswordException prompt in the reader, forget a rejected stored password, cancel keeps the unreadable banner.
  - [x] `src/sync/cloudBookLoader.ts` — remote-refresh reparse of PDF is interactive too (stored password first, prompt fallback, cancel preserves the cached book).
  - [x] `src/components/reader/BookPropertiesModal.tsx` — show the saved PDF password when one is stored (with a forget action); password stays device-local, sync format unchanged.
  - [x] History removal clears the saved password: `CacheManager.removeFromHistory`, sync tombstone/prune paths, and full app-data reset.
  - [x] `src/i18n/en.ts`, `src/i18n/ru.ts` — password dialog strings.
  - [x] Tests for password storage/error detection and the dialog; browser verification with a real encrypted PDF (wrong password, correct password, silent reopen, cancel) in dev and at a subpath; typecheck/tests/build, minor bump, docs and checks recorded.

- [x] PDF data assets (partial text/images missing)
  - [x] Reproduce with Mozilla PDF.js samples in Firefox: JPXDecode, JBIG2Decode and CCITTFaxDecode pages render blank (`nullopenjpeg_nowasm_fallback.js` / `nulljbig2_nowasm_fallback.js`), non-embedded CID fonts with built-in CMaps render blank (`Ensure that the cMapUrl API parameter is provided`), and the CID-0 row of `mixedfonts.pdf` is empty while core and embedded-font rows show.
  - [x] `vite.config.ts` — emit pdfjs-dist `cmaps/`, `standard_fonts/`, selected `wasm/` decoders and the CMYK ICC profile under `pdfjs/` in build (precached) and serve them in dev.
  - [x] `src/parsers/pdfParser.ts` — pass page-relative `cMapUrl`, `standardFontDataUrl`, `wasmUrl`, `iccUrl` and enable `useWasm`; add a regression test for the document parameters.
  - [x] `docs/books.md` — replace the incomplete-rendering limitation with the shipped asset contract.
  - [x] Re-verify the samples in Firefox (dev and production build at `/reader/`, including offline reload), run typecheck/tests/build, bump patch, record checks.
  - [x] Flaky `LibraryView.test.ts` cloud-search test (test-only): the first full-suite run failed `expected null not to be null` on the metadata toggle. Root cause is the same precondition race as the earlier scroll test: the toggle renders only after the async catalog load sets `hasIndexedCatalog`, but `vi.waitFor` only required the search input and folder row, so under full-suite load it passed before the toggle mounted. Fix: require the toggle itself in the same `vi.waitFor`. Isolated test passed repeatedly and the full suite passed twice (472/472). No shipped-code change for this item.

- [x] Cloud account identity
  - [x] Use full Dropbox account_id and OneDrive homeAccountId for OAuth, account labels and new connections.
  - [x] Match history and background checks by exact account in providers, LibraryView and syncEngine.
  - [x] Separate book and download cache by account, preserve compatible old entries and test.
  - [x] Document provider rules, update version and run checks.

- [x] WebDAV history
  - [x] Check account matching in LibraryView and cover changed accounts with tests.
  - [x] Share WebDAV account selection with background updates in providers, App and syncEngine.
  - [x] Include the server in WebDAV addresses across both providers and isolate cached books and partial downloads by account.
  - [x] Keep the source when selecting a ZIP member and save its path in localHistory.
  - [x] Show source URIs in BookPropertiesModal, verify archive paths and cloud cache behavior.
  - [x] Update guides and version, run checks.

- [x] Book properties after cache eviction
  - [x] Pass history sizes and local availability through LibraryView and BookPropertiesModal.
  - [x] Check cached, pinned, evicted and synced-only books, translations, guide and version.

- [x] DjVu outlines
  - [x] Decode NAVM and resolve page destinations in the DjVu worker.
  - [x] Persist the TOC and refresh only old DjVu metadata.
  - [x] Check sample jumps, existing cache and offline use, tests, docs and version.

- [x] Fixed layout documents
  - [x] Diagnose PDF spacing and update text copying and tests.
  - [x] Add DjVu decoder, document integration and text layer.
  - [x] Add width fit and bounded high-resolution rendering to PdfView.
  - [x] Remove offline-ready notification from App and main.
  - [x] Verify samples and offline build, update guides and version.

- [x] PDF interaction
  - [x] PdfView cursor anchoring, text layer and tests.
  - [x] Browser verification, guides, version and checks.

- [x] Fix PDF input and illustrated chapter navigation
  - [x] ReaderView and PdfView controls and tests.
  - [x] Check four turns each way at 2560 × 1440 and correct paginated layout.
  - [x] Verify browsers, update reader guide, version and checks.

- [x] Additional document formats
  - [x] Add Word and RTF parsers, registry, supported extensions and import tests.
  - [x] Implement DOCX TOC and internal link navigation in ReaderView.
  - [x] Add PDF parser, whole-page reader, outline, page navigation and zoom.
  - [x] Verify the supplied files in both browsers, offline cache, tests, guides and version.

- [x] OAuth return-route CI regression
  - [x] Reproduce the missing Dropbox App Key failure with a blank environment key.
  - [x] Supply a test key in reader.test.ts and verify the full suite, typecheck and build.

- [x] TXT encoding handoff and correction
  - [x] Replace the large detector in textEncoding.ts, compare accuracy and remove unused package data.
  - [x] Sync confirmed choices via bookIdentity, localHistory and syncEngine. Match content and archive member before decoding.
  - [x] Connect ingestion, parserClient, BookPropertiesModal, library and reader. Preserve progress and bookmarks during reparse.
  - [x] Check both browsers, test sync and replacement, update guides, version and bundle report.

- [x] Restore OAuth return routes and support large plain text books.
  - [x] Trace OneDrive and Dropbox callbacks, fix routing in App / connectionStore and cover return paths.
  - [x] Add worker TXT detection and streaming segmentation, registry, metadata and ingestion tests.
  - [x] Connect local, cloud and archive open paths to a searchable encoding dialog. Keep internal segments out of navigation.
  - [x] Check generated multilingual fixtures and the local 1.3 MB TXT. Update guides, versions and verify the build.

- [x] Reader navigation and chapter search
  - [x] `PaginatedView.tsx`, column layout and tests — animate a backward turn across a reflow boundary.
  - [x] Reader views, anchor helpers and tests — prevent drift through repeated reading-mode changes.
  - [x] `TocModal.tsx`, styles, translations and tests — search the chapter tree.
  - [x] Reader guide, package versions, typecheck, watchdog, build and browser checks.

- [x] Fix reader navigation on master and audit the changes since 0.42.0.
  - [x] `src/router/`, `src/components/reader/*ScrollView.tsx`, `ReaderView.tsx` and tests — scope history restoration and remove prolonged scroll polling.
  - [x] `PaginatedView.tsx`, `src/reader/`, `src/styles/app.css` and tests — preserve text across fullscreen, line and chapter turns using columns.
  - [x] Review post-0.42.0 changes, address confirmed regressions, update guides and both package files.
  - [x] Typecheck, watchdog tests, production build and Firefox/Edge regression checks.

- [x] Shortened `AGENTS.md` and added documentation placement rules. Moved contracts to `docs/books.md`, `docs/reader.md` and `docs/cloud-sync.md`. Updated `README.md` and `docs/ROADMAP.md`. Documentation only.

- [x] Flaky scroll-chrome offset test (test-only): user full-suite run failed `clamps mobile scroll-linked header offset...` with `--mobile-bottom-offset` staying `0px` (expected `40px`) while the same suite passed locally. Root cause is a race in the test precondition: its `vi.waitFor` only requires shell classes + `--mobile-bottom-h`, which can be true before the chapter loads and `ChapterScrollView` mounts its window-scroll listener, so the dispatched scroll event is missed. Fix the precondition to also require `[data-testid="chapter-scroll-reader"]` (same pattern as the tap-grid test below it), and harden the sibling App-level scroll test the same way. No shipped-code change, no version bump.
  - [x] `src/reader/reader.test.ts` — extend both scroll tests' `waitFor` preconditions with the chapter-scroll mount check.
  - [x] Re-run targeted test repeatedly + full suite; commit as `test:`.
- [x] Sync trigger audit: flush points + periodic timer postponement (`0.43.13`): user report — after uploading a book (percent recalculated locally) on PC 1 and switching to device 2, pressing sync there saw neither the file update nor the percent change until PC 1 re-entered the reader and synced. Audit findings: (a) upload handling marks the book dirty (`markBookStateDirty` in `refreshCachedCloudBookFromFile`) but nothing flushes it — it waits for the 60s periodic tick/lifecycle/manual sync; (b) the periodic timer is a fixed `setInterval`, never postponed by manual/forced syncs, so it can fire seconds after one; (c) `ReaderView` on `visibilitychange=hidden` persists state but does not flush, and the engine's earlier-registered hidden-flush races ahead of that persist (newly enqueued item waits for the next tick); no `pagehide` persist in ReaderView at all; (d) chapter boundaries rely solely on the 450ms-debounced persist + periodic tick. Fix: flush after uploads that refreshed history/cache; self-rescheduling periodic timeout reset after every completed sync cycle; persist-then-flush on hidden/pagehide/unmount in ReaderView; throttled (30s) flush on chapter change; `visible` → throttled `syncIfStale` in lifecycle listeners.
  - [x] `src/sync/syncEngine.ts` — replace fixed interval with rescheduling timeout chain (reset in `syncNow` finally + after each tick), `flushIfDirtyThrottled`, visible→`syncIfStale(20s)`.
  - [x] `src/components/reader/ReaderView.tsx` — hidden/pagehide/unmount persist→flush; chapter-change effect → `flushIfDirtyThrottled(30_000)`.
  - [x] `src/components/library/CloudBrowserView.tsx` — `flushIfDirty()` after uploads that refreshed history/cache.
  - [x] `src/sync/syncEngine.test.ts` — timer postponement (setTimeout spy with distinctive interval) + throttled-flush regression tests.
  - [x] `AGENTS.md`, `package.json`, `package-lock.json`, `PROGRESS.md` — sync-trigger wording, bump patch, typecheck/tests/build, record verification, restart dev server and verify served version.
- [x] WebDAV connection reportedly vanished after server password change (check only): user report from an old version — added WebDAV, changed the server password, and on a sync attempt the item silently disappeared from the menu. Current-code audit: the only `removeConnection` caller is the explicit Disconnect button; connection lists (modal, sync-backend select, quick-source strip, drawer) render from the registry filtered at most by `enabled`, never by auth; `LazyWebDavProvider.isAuthenticated()` does not even contact the server (baseUrl presence), and `probeSyncBackend` failures only toast. The initial WebDAV commit (`51e65ee`) had no auto-remove either. Verified with a regression test simulating the changed password (401 on every request): authenticate + probe fail, connection stays listed/enabled/active and survives a store reload. Verdict: not reproducible in current code and no deletion path found in history; test-only commit, no version bump, no shipped-code change.
  - [x] `src/sync/syncEngine.test.ts` — regression test: 401-everywhere WebDAV connection is retained after failed authenticate/probe and after reload.
  - [x] Record the verdict here (test-only commit; no bump).
- [x] Metadata-catalog enable status does not propagate via the active sync backend (`0.43.12`): user report — enabled the WebDAV metadata catalog on one device while syncing via Dropbox; a second device (same Dropbox sync + same WebDAV connection, created earlier) never auto-enabled it; it only enabled after both devices switched sync to WebDAV. Root cause: the toggle persists `metadataCatalogEnabled` only into the source's own `cloud-config.json`; other devices learn it solely via `applyRemoteCloudConfig` for that source, which runs at most once per CloudBrowserView open of that account. Catalog data itself already syncs via the source when writable (or via the SyncProvider for read-only sources); the missing piece is the *status* travelling through the main sync backend. Fix: carry per-source flags keyed by catalog sourceKey in synced `settings.json` (newest per-source wins), record on toggle (and when applied from a source cloud-config), and apply to local connections after every settings pull + once at startup.
  - [x] `src/types/reader.ts`, `src/storage/settingsStore.ts` — `metadataCatalogSources` synced field: sanitize, per-key merge in `applyRemoteSyncedSettings`, `recordMetadataCatalogSourceFlag`.
  - [x] `src/storage/connectionStore.ts` — `catalogSourceKeyForConnection`, `setMetadataCatalogEnabled` (local upsert + settings flag + source cloud-config), `applyMetadataCatalogFlags`; record flag when applying a source cloud-config.
  - [x] `src/components/library/CloudConnectionsModal.tsx` — toggle goes through `setMetadataCatalogEnabled`.
  - [x] `src/sync/syncEngine.ts`, `src/App.tsx` — `onSyncedSettingsApplied` hook after settings pulls; startup application in App.
  - [x] Tests — settings merge/sanitize, toggle records flag, apply-to-connection (two-device via settings payload), failed older flag does not override newer.
  - [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, typecheck/tests/build, record verification, restart dev server and verify served version.
- [x] Aborted Dropbox connect leaves a zombie connection in the list (`0.43.11`): user report — corporate firewall aborted Dropbox connection creation, yet the connection appeared in the list. Root cause confirmed: `createPendingDropboxAuth` upserts (persists) the connection BEFORE building the authorize request/redirect, so any failure or abandonment (blocked redirect, error callback, failed code exchange) leaves an unauthenticated entry. OneDrive already does this correctly: its pending login lives only in session storage and the connection is saved solely in `completeOneDriveLogin` after a successful MSAL callback (locked by `listConnections() == []` after `createPendingOneDriveAuth` in `onedrive/connection.test.ts`). Fix: mirror OneDrive for Dropbox — carry the config snapshot in the pending OAuth session, build the provider from it without persisting, save the connection only after a successful code exchange; on error/failure nothing is persisted (existing connections keep their previous config).
  - [x] `src/storage/connectionStore.ts` — extend `PendingOAuthSession` with the config snapshot; `createPendingDropboxAuth` no longer upserts (clears pending session when the authorize request fails); extract `getOrCreateDropboxProvider(config)` shared by `getProviderInstance`/pending/callback; callback upserts only after `handleOAuthCallback` succeeds.
  - [x] `src/sync/syncEngine.test.ts` — update the OAuth test (pending connect is not a book source until the callback lands) and add regression tests: no list entry after `createPendingDropboxAuth`, after an `?error=` callback, and after a failed code exchange.
  - [x] `src/storage/onedrive/connection.test.ts` — verified existing coverage: failed first sign-in leaves `listConnections() == []` (no change needed).
  - [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, typecheck/tests/build, record verification, restart dev server and verify served version.
- [x] README audit against current `master` (`0.43.10`): user asked whether README matches the project's current state; fix/supplement where stale (docs-only, no version bump).
  - [x] `README.md` — browser-support claim (Safari dropped; Chromium + Firefox per AGENTS), Key Features gaps (line stepping + anchor preservation, synced custom assets, WebDAV/OneDrive beside Dropbox, resumable downloads/cover thumbnails/metadata catalog/ZIP codepage), development commands (`build:analyze`, `gen:test-books`, gated dev test-books), Dropbox subfolder preset `Books` + hidden app-key toggle + permissions wording, OneDrive hidden client-ID note, Pages workflow PR-checks trigger, roadmap pointer.
  - [x] Verify links/paths and `git diff --check`; commit as `docs:` (no version bump).
- [x] Cloud upload picker prompts for media permissions on Firefox Android (`0.43.10`): user report — tapping Upload in the cloud browser made Android ask for audio/microphone rights for the app. Investigation: no media API (`getUserMedia`/`mediaDevices`/`MediaRecorder`/`AudioContext`/`SpeechRecognition`, `capture=`, `showOpenFilePicker`) exists in any commit on any branch, in dependencies (incl. MSAL), or in the built bundle — the "Astra used a media API" theory does not hold. The one unrestricted file input in the app is the cloud upload picker (`CloudBrowserView.tsx`, added in `cbd9c95`): without `accept`, Android receives a `*/*` picker intent incl. media categories and prompts for media access. Fix: give it the same book-extension `accept` as the library picker.
  - [x] `src/components/library/CloudBrowserView.tsx` — add `accept=".fb2,.epub,.zip,.fb2.zip"` to the upload file input.
  - [x] `src/components/LibraryView.test.ts` — assert the upload input carries the book-extension accept.
  - [x] `package.json`, `package-lock.json`, `PROGRESS.md` — bump patch, run typecheck/tests/build, record verification, restart dev server and verify the served version.
- [x] Column paginated rework on `master` (`0.43.6`): (user report: at `d804531` text never disappeared — that was the experiment branch — but the fullscreen entry point didn't match the exit point mid/end chapter; no line-by-line paging; plus earlier issues to re-check: position loss on exit to menu, TOC current chapter, mode-switch drift, continuous chapter walking). Done: position = (pageIndex, whole-line offset) with anchor snapshot preservation across layout/fullscreen changes via the existing ReadingAnchor sync mechanism (capture before, resolve after settle; stale settle-timer closures read layout from the ref), line stepping (ArrowUp/Down, Alt+wheel, vertical touch drag; page turns reset offset), emit guarded against mid-slide-animation captures. Ported from `feature/flow-paginated`: ChapterScrollView and ContinuousScrollView wholesale (landing loop/watch, teleport-signature guard), `getChapterVirtualPage`, instant `setDocumentScrollY`, `overflow-anchor: none`, TOC scroll-to-current on open. MCP (390×844, real book): fullscreen in/out preserves the first line mid-chapter across repeated toggles (involution-stable), line steps ±, mode-switch round-trip paginated→chapter→continuous→paginated returns to the same block, TOC highlights and scrolls to the current chapter, reopen-after-menu lands on the saved page. The `0.43.5` clamp change was NOT necessary (wrong diagnosis — disappearance was the experiment branch, not master) and is reverted to the strict clamp; the re-measure listeners are kept (harmless robustness). Continuous walking is the ported feature implementation (unit-covered; synthetic wheel/keydown can't drive native scroll in MCP). Follow-up (`0.43.7`–`0.43.8`): preserving the within-column offset after a shrink left pages half-empty, and canonical landing moved the anchor to mid-page; snapshot application now forces a column break before the anchor block so columns re-form from the anchor line — page full, anchor at top, entry/exit coincide, involution-stable across repeated toggles (MCP-verified mid-chapter incl. line steps). Correction (`0.43.9`, user decision): Firefox rejects `break-before: column` outright (verified in MCP — the style never sticks, and `page` doesn't break multicol either), so the forced-break path only ever worked in Chromium and would have made behavior differ per engine. Removed it: canonical landing (page containing the anchor in the new layout, offset 0) is used unconditionally — pages always full, anchor line in the page's upper part after fullscreen/resize. The flow variant on `feature/flow-paginated` remains the alternative where top-line coincidence + full pages both hold.
- [x] `src/reader/scrollChrome.ts` — clamp stage size only beyond 2× the physical screen (lagging screen reports during fullscreen transitions must not truncate page height).
- [x] `src/components/reader/PaginatedView.tsx` — re-measure stage on window/visualViewport resize and after `fullscreenchange` settles (immediate + next frame + 350ms), so a transiently mis-measured layout after exiting fullscreen corrects itself instead of sticking (text could disappear).
- [x] Tests, `package.json`, `package-lock.json`, `PROGRESS.md`, `AGENTS.md` — clamp regression tests (incl. lagging-report pass-through); bump patch and verify (MCP: fullscreen on/off returns to the exact page, turns exact).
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

- **0.52.3, master**. A grouped duplicate row now displays (and opens)
  the copy whose edition matches the synced index entry: history items
  carry `syncedContentHash` from their matched entry, and the dedupe
  merge adopts that copy's `fileSize`/`localBook` even when an
  older-edition copy was opened more recently. Previously the row
  showed the stale copy's size (213.7 KB) until opening it refreshed
  that record in place to the new edition (226.3 KB) — now the current
  edition copy is used directly, with no redundant re-download.
  Typecheck, 486 watchdog tests in 43 files and build passed
  (startup 269.13 kB raw / 76.17 kB gzip).

- **0.52.2, master**. Duplicate Recent rows for one cloud book (legacy
  `user@webdav:` vs host-qualified identity, different editions) are
  handled at three layers, none of which changes index sync semantics:
  (a) `getCloudBookCacheLocation` falls back to the single
  account-compatible `::member` record across cache namespaces, so
  archive members refresh in place instead of duplicating on
  re-download; (b) Recent grouping is now a union over contentHash,
  `bookId`, and canonical provider+account-compatible-label+path
  (including `::member`), so different editions of one book show one
  row with group-wide pin/remove actions; (c) on pull cycles the sync
  engine absorbs same-`bookId` duplicate records when the winner
  already carries the index entry's edition hash, has its payload,
  and the loser's anchor chapter resolves in the winner — merging pin
  and bookmarks, then deleting the loser record/payload/state. The
  shared index entry is never tombstoned. Typecheck, 485 watchdog
  tests in 43 files and build passed (startup 269.13 kB raw /
  76.18 kB gzip), incl. regression tests for the zip-member probe,
  cross-edition grouping, and absorption (+ its no-adopt negative).
  Real-device retest on the affected phone pending.

- **0.52.1, master**. The cached-book sweep on pull cycles no longer
  probes every cached book on the server: candidates are selected from
  the pre-merge remote entries of the just-received progress index —
  a cached book is probed/downloaded only when its index entry
  `contentHash` (matched by `syncBookId`, then `sourceUri`, then
  identity match) differs from the cached copy's hash (size mismatch
  also counts). Unchanged cached books cost zero provider requests.
  The merged index cannot be used for this filter because its hash
  follows the progress-conflict winner, so `mergeHistory` now returns
  the remote entries separately. Typecheck, 481 watchdog tests in 43
  files and build passed (startup 267.92 kB raw / 75.81 kB gzip);
  the sweep regression seeds a remote index and asserts the unchanged
  cached book is never probed. Real-provider two-device retest pending.

- **0.52.0, master**. Pull sync cycles (manual sync, visibility/startup
  refresh via `syncIfStale`) now also refresh cached book files: after
  `mergeHistory`, `downloadChangedCachedBooks` probes every locally
  cached cloud book (pinned or not, OPFS payload present) through the
  existing `checkRemoteBookUpdate` and re-downloads only the editions
  whose server ETag/size/mtime changed, with per-book failure isolation.
  Excluded: opened-book pulls (reader checks that book itself),
  dirty-only flushes (reader chapter changes, periodic tick), backend
  switches, and history-only books without a payload. `checkRemoteBookUpdate`
  gained an in-flight guard so the reader-open check and the sweep cannot
  download the same book concurrently; the cycle result reports
  `updatedBooks`. Previously sync moved only the percent/anchor, so a
  phone showed the new edition's percent while still holding the old
  file until the book was opened. Typecheck, 481 watchdog tests in 43
  files (incl. the new sweep regression) and build passed (startup
  267.23 kB raw / 75.60 kB gzip). Real-provider two-device retest pending.

- **0.51.2, master**. Prose anchors carry `text-justify: none`:
  with the default justified alignment, a space inside a link's
  displayed text (e.g. `https://t. me/...` in the source while the
  `href` is clean) expanded across the whole line on non-last
  lines, so the URL looked broken (`https://t.` + gap + `me/`,
  underline drawn across the gap) although it opened correctly.
  Reproduced in isolation in Firefox (gap only with the space in
  the text; clean URL wraps at slashes) and fixed by the rule;
  Chromium does not stretch there either way. Typecheck, 480
  watchdog tests in 43 files and build passed (startup 266.42 kB
  raw / 75.41 kB gzip), incl. a CSS regression assertion. Firefox
  dev check in the real reader: computed `text-justify: none` on
  prose anchors and a natural-width space in an injected spaced
  URL, no console errors.

- **0.51.1, master**. In paginated mode the header's in-chapter count
  (`[page/total] Chapter`) now reports virtual pages via
  `getChapterVirtualPage` (chapter weight / `charsPerPage` and the
  in-chapter fraction) — the same basis as the overall status bar
  (`getVirtualPageNumber`/`totalVirtualPages`), the TOC `pageLength`
  and both scroll modes — instead of the number of rendered CSS
  columns (which also shifted with the hidden-prefix `origin`
  mechanism). Navigation, turn bounds and anchors still use the
  rendered column count; only the reported numbers changed. The two
  tests that encoded rendered counts now assert virtual pages even
  when the mocked rendered width differs (2 rendered columns vs. 3
  virtual; image-load re-emit keeps 1/1 instead of following the
  rendered count). Typecheck, 480 watchdog tests in 43 files and
  build passed (startup 266.42 kB raw / 75.40 kB gzip). Firefox dev
  check with `synthetic-multi-chapter.epub` in paginated mode:
  header `[1/9] Chapter 1` against overall status `0.00% 1/350`,
  unchanged across 1280 × 800 and 390 × 844, no console errors.

- **0.51.0, master**. Encrypted PDFs prompt for a password only when PDF.js
  actually rejects the document as password protected; a correct password
  is stored device-locally (separate `folio-pdf-passwords-v1` key, never in
  synced metadata/progress/settings, sync format unchanged), reopened
  silently, shown in book properties with a forget action, and cleared
  together with the history entry (explicit removal, sync tombstone/prune,
  app-data reset). Typecheck, 480 watchdog tests in 43 files and build
  passed (startup 266.42 kB raw / 75.40 kB gzip). Firefox verified a real
  AES-256 encrypted sample in dev and in the production build at `/reader/`:
  prompt on import, incorrect-password message, correct password opens,
  silent reopen, cancel shows the unreadable banner in the reader, mobile
  390 × 844 dialog fits, unencrypted PDFs still open without any prompt,
  and removing the book from history cleared the stored password. The
  encrypted fixture remains in gitignored `test-books/encrypted-sample.pdf`
  (password `secret123`) for manual rechecks.

- **0.50.4, master**. PDF.js now receives its data assets: page-relative
  `cMapUrl`, `standardFontDataUrl`, `wasmUrl` and `iccUrl` with `useWasm`
  enabled, copied verbatim from pdfjs-dist under `pdfjs/` by the
  `folio-pdfjs-assets` Vite plugin and precached (266 entries, 6,498 KiB;
  startup unchanged at 263.97 kB raw / 74.68 kB gzip). Typecheck, 472
  watchdog tests in 41 files (full suite run twice; one unrelated
  cloud-search flake fixed in its `waitFor` precondition, see the active
  plan) and build passed. Firefox verified the Mozilla samples before
  (blank JPX/JBIG2/CCITT pages, blank CJK page, empty CID-0 row in
  `mixedfonts.pdf`) and after (all render; CID-0 row present), in dev and
  in the production build served at `/reader/`, including an offline
  reload after service-worker activation. Copies of the samples remain in
  gitignored `test-books/` for manual rechecks.

- **0.50.3, master**. Typecheck, 471 watchdog tests in 41 files and build passed.
  Startup 263.97 kB raw / 74.67 kB gzip. Firefox at 1280 × 800 (EN) and
  390 × 844 (RU) displayed account IDs without overflow and prompted for a
  mismatched Dropbox account. No failed assets or console errors. OAuth tested
  with simulated providers only. Legacy truncated IDs cannot establish ownership.
  AGENTS.md is 7,496 bytes. Relative guide links checked.

- **0.50.2, master**. Typecheck, 461 watchdog tests in 41 files and build passed.
  Startup 262.98 kB raw / 74.47 kB gzip. Firefox at 1280 × 800 (EN) and
  390 × 844 (RU) showed the saved user, host, port and path before and after
  caching and prompted for an uncached book after changing users. An initial
  partial mock tried the reserved test host. Repeated with mocked file transfer,
  no console errors or overflow. No user server contacted. Legacy user-only
  addresses cannot identify a server retroactively.

- **0.50.1, master**. Typecheck, 449 watchdog tests in 41 files and build passed.
  Startup 262.76 kB raw / 74.38 kB gzip. Firefox with seeded metadata at
  1280 × 800 (EN) and 390 × 844 (RU) showed the original size after clearing
  cache and unknown size for a history-only entry. No overflow, console errors
  or failed requests. No live cloud account used.

- **0.50.0, master**. Typecheck, 446 watchdog tests in 41 files, build and
  bundle analysis passed. Startup JS 262.61 kB raw and 74.33 kB gzip.
  Precache 3,719.93 KiB. Firefox opened the previously cached 226-page DjVu
  and navigated to all six outline destinations (1, 9, 73, 151, 215, 225).
  The /reader/ build upgraded the cached outline offline, retained page 11
  and opened page 73 via TOC search. Verified the 390 × 844 layout and
  hidden TOC on the two-page sample. No console errors or failed assets.

- **0.49.0, master**. Typecheck, 441 tests in 39 files, production build and
  bundle analysis passed. Startup JS 262.21 kB raw and 74.20 kB gzip.
  Precache 3,713.43 KiB including the 573,538-byte DjVu decoder.
  Firefox and Edge verified the /reader/ build at 1280 × 800 and 390 × 844
  across English and Russian. Tested PDF width and page fit, panning,
  zoomed detail down to the bottom of a 744 × 7272 diagram, and identical
  plain-text copy payloads for page 7 of the ordinary PDF. Checked both
  DjVu samples, jumps to pages 11 and 226, and offline reload with OCR
  selection on page 11. No console errors or failed assets in final checks.
  No live cloud account or physical touchscreen checks. See docs/books.md
  for supported DjVu inputs.

- **0.48.0, master**. Typecheck, 434 tests in 37 files, production build and
  bundle analysis passed. Startup JS 262.24 kB raw and 74.19 kB gzip.
  Precache 3,122.16 KiB. Firefox and Edge at 1280 × 800 kept the pointer
  within two CSS pixels of the original PDF point across six Ctrl-wheel
  zoom steps in each direction. Verified Cyrillic drag selection and the
  native copy event at fit size and after zoom. Prevented system clipboard
  writes during automation. Also verified offline after reload at /reader/
  in Firefox at 390 × 844. No console errors. Image-only pages require OCR
  outside the app. Selection is limited to the current page.

- **0.47.1, master**. Reproduced the illustrated RTF returning to 1.58% after
  four turns forward and four back. Fixed late layout measurements in the
  shared paginated view. All four return pages matched the original block
  and image rectangles in Firefox and Edge at 2560 × 1440. Also verified
  Firefox fullscreen at 2048 × 1152 CSS pixels and the illustrated DOC.
  Checked PDF clicks, wheel turns, Ctrl + wheel zoom and zoomed page scrolling
  in Firefox and Edge, including 390 × 844 and 1280 × 800 layouts. No console
  errors. Typecheck, 428 tests in 36 files and production build passed.
  Startup JS 262.24 kB raw, 74.19 kB gzip. No outstanding local blockers.

- **0.47.0, master**. Typecheck, 424 watchdog tests in 35 files with a blank
  Dropbox key, production build and bundle analysis passed. Startup JS 262.25 kB
  raw, 74.20 kB gzip. Workbox precache 3,119.46 KiB, including the two PDF.js
  modules (1,865,360 bytes raw, 553,523 gzip).
  Firefox and Edge opened all four standalone samples at /reader/ in English
  and Russian across 390 × 844 and 1280 × 800 layouts. Verified DOCX links
  to a third-level heading, 23 outline entries, nine images, table wrapping
  and scroll navigation. Verified Cyrillic and images in DOC and RTF.
  PDF had 115 pages and 14 outline entries. Tested outline jump, Ctrl + wheel,
  page fit, offline reload, restored position and offline page turns.
  Remaining checks need a physical touchscreen for pinch zoom and live cloud
  accounts for end-to-end replacement. See docs/books.md for format limitations.

- **0.46.0, test-only**. Reproduced the missing Dropbox key failure and verified
  the fix locally with CI enabled and a blank `VITE_DROPBOX_APP_KEY`. All 406
  tests, typecheck and production build passed. GitHub Actions awaits the push.

- **0.46.0, master**. Typecheck, 406 watchdog tests in 32 files, production
  build and bundle analysis passed. Detector 9,377 bytes raw and 5,484 gzip.
  Startup JS 260.46 kB raw, 73.67 kB gzip. Workbox precache 1,204.78 KiB.
  The compact detector decoded 38/38 regression samples after tuning, compared
  with 35/38 on 5794aff. Both Firefox and Edge recognized all 14 generated files.
- Verified library and reader editing, cancellation and offline reload under
  `/reader/` on desktop and mobile, RU and EN. A UTF-8 → Windows-1251 → UTF-8
  round trip preserved offset 314005 and the bookmark. Transferred the Firefox
  index entry to a clean Edge profile. The same file resumed at 42% with the
  bookmark and no prompt. Gzip sync covered by an in-memory provider. No live
  account used. Firefox recorded dev icon 404s during server updates, both
  icons served 200 on recheck from dev and preview. No console errors.

- **0.45.0, master**. OneDrive and Dropbox callbacks restore the initiating route.
  Tests cover success, cancellation, errors and navigation during login. Live
  provider sign-in remains a manual check with a configured account.
- TXT import, selectable encoding, bounded segments and cross-segment search
  passed typecheck, all 384 tests in 31 files, production build and bundle analysis.
  Startup JS measured 256.38 kB raw and 72.47 kB gzip. The separate detector
  adds 709.27 kB gzip to offline precaching. Firefox recognized all 14 fixtures.
  A 1,323,162-byte UTF-8 book round-tripped through 19 segments, preserving
  normalized line breaks. A 3 MiB single line reached its last marker in segment 77.
- Firefox and Edge at 1280 × 800 and 390 × 844 showed preserved blank lines
  and restored 55% offline under `/reader/`. Verified RU and EN, encoding
  selection, cancellation and immediate reload after deliberate jumps.
  No console errors or failed assets. Live cloud authorization, real low-end
  hardware and battery usage were not measured.

- **0.44.0, master**. Reused the TOC search idea from `2b7ab9e` with ancestor paths and preserved expansion. Restored slide, fade and cover turns after reflow. Both scroll views use glyph rectangles, matching text widths and the incoming position until scrolling. Reuse an open chapter when switching layouts.
- Typecheck, 355 watchdog tests in 30 files and production build passed. Startup JS 253.14 kB raw and 71.44 kB gzip. Firefox at 1280 x 800 and 390 x 844 preserved the top word across fullscreen and seven consecutive mode switches. Verified backward turns in all animation settings, scroll gestures, English and Russian title search, clearing, no matches, chapter selection and offline reload under `/reader/`. No console errors or failed assets. Firefox logged a warning about pending permissions during fullscreen.

- **0.43.14, master**. Reviewed the 31 commits in `655d472..4a422a8`. Restored full-height column pages from the leading character, fixed footnote transitions, EPUB fragments, standalone images and trailing empty pages. Resolve the visible line geometrically when the drawer intercepts a caret probe. Scoped history restoration to reader entries. Both scroll modes now respond to layout and input events without prolonged position polling. Chapter sync waits for the destination state. Fixed grouped Recent actions, catalog flag merges, WebDAV collection checks and OneDrive session expiry and conditional placeholder cleanup.
- Typecheck, 344 watchdog tests in 29 files and production build passed. Startup JS 252.47 kB raw and 71.20 kB gzip. Firefox and Edge checks included 1280 x 800 and 390 x 844, English and Russian UI across the two browsers, repeated fullscreen, all four page animations, line and chapter turns, both scroll modes, TOC, bookmarks, search, footnotes, Settings Back, synthetic EPUB and the last page of the 8+ MB FB2. The production shell and cached book reloaded offline under `/reader/` in both browsers.

- Agent guide under 32,768 bytes including local workflow instructions. All 70 relative links checked across the guide, README, roadmap and three engineering guides. Typecheck, 312 tests and production build passed.

- **Sync triggers: upload flush, persist-then-flush, timer postponement (`0.43.13`, baseline `4cc28e3`)**: audit after a report where an uploaded book's recalculated percent stayed invisible to a second device until the first PC re-entered the reader and synced. Uploads already marked the book dirty but nothing flushed it (now `flushIfDirty()` after uploads that refreshed history/cache in `CloudBrowserView`); ReaderView `hidden` persisted without flushing and raced the engine's earlier hidden-flush (now persist→flush on hidden/pagehide/unmount); chapter changes now flush throttled at 30s (`flushIfDirtyThrottled`) instead of waiting for the tick; `visible` triggers a throttled `syncIfStale(20s)` pull. The fixed 60s `setInterval` became a self-rescheduling timeout chain reset after every completed sync cycle, so manual/forced syncs postpone the next periodic run by a full interval. `npm run typecheck`, `npm test` (312/312, incl. timer-postponement and throttled-flush regression tests), `npm run build` (250.96 kB / 70.70 kB gzip) passed. Real two-device retest pending.

- **Metadata-catalog status via the sync backend (`0.43.12`, baseline `9c48e71`)**: enabling a source's metadata catalog used to persist only into that source's `cloud-config.json`, so a second device syncing via another backend (e.g. WebDAV catalog while Dropbox is the sync backend) never learned the flag until it opened that source's cloud browser or switched sync to it. The per-source enable status now rides in synced `settings.json` (`metadataCatalogSources`, keyed by catalog sourceKey, per-source newest-wins merge with sanitize); toggles record it (`ConnectionStore.setMetadataCatalogEnabled`, also used by the modal), applying a source cloud-config records it too, and it is applied to matching local connections after every settings pull (`onSyncedSettingsApplied` → `applyMetadataCatalogFlags`) and once at startup. Catalog *data* keeps its existing routes (source itself when writable, SyncProvider fallback when read-only). `npm run typecheck`, `npm test` (309/309, incl. settings-merge and two-device WebDAV toggle/apply regression tests), `npm run build` (250.14 kB / 70.54 kB gzip) passed. Real two-device retest pending.

- **No zombie connections on aborted sign-in (`0.43.11`, baseline `cd06b2a`)**: Dropbox `createPendingDropboxAuth` used to persist the connection before the authorize redirect, so a firewall-blocked/abandoned/failed sign-in left an unauthenticated entry in the list (user report). It now mirrors OneDrive: the config snapshot rides in the pending OAuth session, the provider is built from it via `getOrCreateDropboxProvider` without persisting, and the callback upserts the connection only after a successful code exchange (error callback / failed exchange persist nothing; reconnects keep the previous config until success). OneDrive verified already correct and covered. `npm run typecheck`, `npm test` (307/307, incl. two new Dropbox regression tests), `npm run build` (246.89 kB / 69.82 kB gzip) passed. Pre-existing zombie entries from older versions are not auto-removed; users delete them via the connection's Disconnect action.

- **Cloud upload restricted picker (`0.43.10`, baseline `6b73859`)**: Firefox Android prompted for audio/microphone app permissions when opening the cloud Upload picker — the one file input without `accept` (added in `cbd9c95`), so Android got a `*/*` intent incl. media categories. No media API exists anywhere in history/deps/bundle (pickaxe-verified); the upload input now carries the library picker's book-extension `accept` (`.fb2,.epub,.zip,.fb2.zip`), locked by a regression assertion in `LibraryView.test.ts`. `npm run typecheck`, `npm test` (305/305), `npm run build` (245.85 kB / 69.68 kB gzip) passed. Phone retest of the Upload flow pending.

- **Canonical columns, forced break removed (`0.43.9`, baseline `9605576`)**: Firefox rejects `break-before: column` (verified live in MCP: inline set is dropped, `page` doesn't break multicol), so the forced-break path is removed for uniform behavior; snapshot lands at the canonical page start for the anchor (offset 0). `npm run typecheck`, `npm test` (305/305), `npm run build` (245.85 kB / 69.69 kB gzip) passed. MCP: fullscreen cycles keep pages 97–99% full with the anchor block visible in the page's upper part, stable after settling.

- **Forced-break canonical pages (`0.43.8`, baseline `2170b05`)**: `npm run typecheck`, `npm test` (305/305), `npm run build` (245.85 kB raw / 69.69 kB gzip) passed. MCP Firefox 390×844 on the real book: fullscreen cycles mid-chapter preserve the anchor line (incl. line-stepped offsets, involution-stable across repeated toggles), pages stay full with whole lines at both edges (screenshot-checked), next/prev after forced break exact. Real-phone retest pending.

- **Canonical page re-formation on resize (`0.43.7`, baseline `fa3ff42`)**: snapshot application now lands at the start of the canonical page containing the anchor line in the new layout (offset 0) instead of preserving the old within-column pixel offset, which after a stage shrink left the page mostly empty (only the column remainder below the anchor was shown). MCP verified: fullscreen cycles preserve the anchor block with full pages, turns/back exact, reopen exact, TOC scrolls to current. The `0.43.5` clamp loosening is reverted in this line (strict clamp restored; re-measure listeners kept).

- **Column paginated rework (`0.43.6`, baseline `4ca1017`)**: `npm run typecheck`, `npm test` (305/305), `npm run build` (startup 245.85 kB raw / 69.69 kB gzip) passed. MCP Firefox 390×844 on the real book: fullscreen toggles mid-chapter preserve the first line across repeated cycles (involution-stable), line steps ± work, mode-switch round-trip returns to the same block, TOC scrolls the current chapter into view, reopen-after-menu lands on the saved page/offset. The `0.43.5` clamp loosening is reverted (unnecessary — wrong diagnosis); re-measure listeners kept.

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

- **Known limitations**: Changing from desktop to narrow mobile width can put the preserved word inside a newly wrapped line. A subsequent previous/next pair can return to the beginning of that line. Real provider accounts and physical low-end devices were not tested. Settings writes have no atomic version check. OneDrive cannot guarantee atomic history replacement. WebDAV versioned history needs a strong ETag exposed to the browser. Very large individual chapters still require full chapter layout.
- **Exact Next Step**: On an authorized test deployment, verify sync handoff on two devices, including an upload, a chapter change and switching the catalog flag. Repeat the reader checks on low-end Android hardware. Google Drive remains pending.
