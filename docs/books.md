# Book ingestion, cache and reading position

## Parser architecture

[AbstractBookParser](../src/parsers/core/abstractBookParser.ts) supplies suffix
matching, per-job progress and resource cleanup, and validates metadata
candidates. TXT, FB2, FB3, EPUB and DOCX extend it directly. DOC and RTF share
[AbstractLegacyWordParser](../src/parsers/legacyWord/abstractLegacyWordParser.ts)
for byte buffering and chapter building. PDF and DjVu share
[AbstractFixedPageParser](../src/parsers/fixedPage/abstractFixedPageParser.ts)
for session lifetime and physical page metadata. Keep each handler stateless.

Compose the [XML helpers](../src/parsers/xml/) and
[ZIP helpers](../src/parsers/archive/) where policies match. FB2 tolerates
malformed streaming XML, EPUB defers XHTML sanitization, and DOCX streams
strict namespace-aware parts with inflation limits. Header and cover readers
reuse individual helpers and can stop before full ingestion.

## Unsupported format signatures

The [signature detector](../src/parsers/signatures/index.ts) identifies formats
from their bytes and container structure. Local imports and individual cloud
opens report the identified format in the current locale. The
[diagnostic suffixes](../src/parsers/signatures/extensions.ts) expand local
file selection and cloud browsing. Upload, archive member eligibility and
catalog indexing use their existing rules.

The [book open error handler](../src/i18n/bookOpenError.ts) gives the picker,
drag-and-drop, archive selection, cloud opens and reader refreshes the same
localized format message, including when a parse error wraps the diagnostic.
Each view supplies its banner or toast and any fallback for other failures.
Cancelled opens stay silent.

Probe a source before beginning local replacement or parsing. For a ZIP
collection, preserve the member picker and honor an explicitly selected
member. If an automatic ZIP open or cached member refresh fails to find a
supported member, try the outer signature before returning the archive error.
TXT and Markdown inputs may contain markup, text-document headers or printable magic
prefixes as plain text. Confirm binary bytes before treating a printable
prefix as a binary signature in TXT.

- Read up to 4 KiB initially. In OLE compound files, read up to 256 sectors
  for the directory, allocation tables and Word header. The Word File Information
  Block identifies Word 1.0, 2.0, 6.0 and 95. Flat Word 1/2 and compound Word
  6/95 files with a `.doc` suffix and a supported header proceed to the DOC
  parser. The compound probe reads up to 56 bytes of the Word stream. The
  parser validates the full piece table for fast saves. Unsupported variants
  and legacy Word documents with other suffixes retain their format diagnostics.
  Use the shared Word 6/95 name for the ambiguous FIB version `0x68`.
  [Word binary format](https://www.loc.gov/preservation/digital/formats/digformatspecs/Word97-2007BinaryFileFormat%28doc%29Specification.pdf#page=134)
- Use Palm database record offsets to recognize PalmDOC, eReader, Plucker,
  iSilo and zText. A MOBI header can identify KF8 and a Print Replica marker
  can identify AZW4. The shared MOBI, AZW and PRC signature identifies their
  family. Topaz, KFX, LIT and Sony BBeB have distinct binary signatures.
  [MOBI format](https://wiki.mobileread.com/wiki/MOBI)
- Look for declared FB3 parts or a namespaced description at the canonical
  path alongside the body in ZIP. An FB3 package with the `.fb3` suffix
  proceeds to the parser. Also recognize OpenDocument and legacy
  OpenOffice packages by media type, and OOXML variants and XPS by declared
  parts. Cap the ZIP probe at 1 MiB of reads and 4,096 entries, and inspect
  only small package markers. [FB3 schemas](https://github.com/gribuser/fb3)
- Identify CBZ by image entries with a CBZ suffix or a ComicInfo marker.
  RAR, 7-Zip and TAR signatures identify the archive family, including their
  use as comic containers. Gzip, XZ and Bzip2 identify the compression
  wrapper. Also recognize CHM, HTML, MHTML, PostScript, WordPerfect, Write
  and selected legacy Office and Works documents.

The [signature fixtures](../src/parsers/signatures/signatures.test.ts) exercise
renamed files, truncated headers, ambiguous signatures and existing supported
formats. A probe that reaches its limit, encounters malformed structure or
lacks a recognizable signature yields no format name.

## FictionBook 3

[FB3 packages](../src/parsers/fb3/package.ts) resolve the description and
body through OPC relationships, declared content types or their canonical
paths. The [body parser](../src/parsers/fb3/body.ts) streams XML in the
generic parser worker, builds an eager chapter cache and preserves nested
sections in the table of contents. Internal links resolve to cached
chapters, and referenced notes open in the reader overlay. Embedded images
use body relationships, and the package thumbnail supplies the cover.
The package allows up to 16,384 ZIP entries, a 16 MiB ZIP directory,
256 MiB of body XML and 2 MiB per auxiliary XML part. Raster images are limited to 16 MiB each and
passive SVGs to 2 MiB each. Body image relationships can also retain supported
HTTPS links for later display in the reader. Cloud catalog scans on
range-capable providers read the package directory and description without
inflating the body.

## Word, RTF, PDF and DjVu

- [DOCX](../src/parsers/docx/docxParser.ts) reads the OOXML package directly. Resolve
  TOC hyperlinks to Word bookmarks and use heading styles and outline levels
  for structure. Keep generated internal links local to the reader. Preserve
  list numbering, tables and supported embedded raster, WMF and EMF images. The namespace-aware
  [document reader](../src/parsers/docx/document.ts) streams word-processing events
  into paragraph and table renderers. The chapter writer checks the HTML size
  before adding each block and records bookmark locations so forward links can
  be resolved against staged chapters after parsing.
  Sheet layout uses the first valid section's paper size and margins, paragraph
  spacing and indents, and supported local fonts. Empty body paragraphs contribute
  bounded vertical gaps without adding book-mode blocks. Theme fonts, headers,
  footers and later sections' paper geometry are omitted.
- [Word 97–2003](../src/parsers/legacyWord/doc/docParser.ts) follows the compound
  file allocation chains to read Word streams. It uses the text piece table
  to decode the main story, applies paragraph and character properties, and
  emits visible field results and inline raster pictures. It also reads embedded
  OfficeArt WMF and EMF pictures, with bounded decompression for DEFLATE records.
- [Word 1.0 and 2.0](../src/parsers/legacyWord/doc/flatWordHeader.ts) open full-save
  Windows files with a flat header. The reader decodes the main story in chunks,
  treats each CRLF pair as one paragraph break and keeps visible field results.
  This path imports text from the main story.
- [Word 6.0 and Word 95](../src/parsers/legacyWord/doc/word6/word6Header.ts) use the
  same compound file reader and a separate fixed header for Windows FIB
  versions `0x65`, `0x66`, `0x68` and `0x69`. The reader uses
  `fcMin`, `fcMac` and `ccpText` to validate the contiguous main story in full
  saves. Fast saves use a [piece table](../src/parsers/legacyWord/doc/word6/word6TextPieces.ts)
  in the Word stream to map the main story to single-byte text ranges in logical
  order. Both paths decode text in chunks. Legacy Windows DOC selects Windows-1251
  for recognized Cyrillic language IDs and Windows-1252 otherwise. The DOC
  controls preserve paragraphs, line breaks and visible field results. The
  [picture lookup](../src/parsers/legacyWord/doc/word6/pictureLookup.ts) uses
  character bin tables and formatting pages to match visible picture markers
  with embedded records. It stores a BMP asset for each supported WMF picture
  containing a single uncompressed 8-bit indexed StretchDIB bitmap and passes
  other embedded WMF pictures to the metafile renderer. Fast saves can also use
  [embedded object previews](../src/parsers/legacyWord/doc/word6/objectPreview.ts)
  from referenced `ObjectPool` storages. They import supported indexed bitmaps
  as BMP assets. Preview lookup allows up to 48 stream attempts and 16 MiB of
  preview stream data per document. Object previews come from embedded data.
  Simple `INCLUDEPICTURE` fields can retain supported HTTPS links for optional
  reader loading. Other stories, styles, encrypted documents,
  Macintosh files and multibyte variants remain outside this coverage.
- [RTF](../src/parsers/legacyWord/rtf/rtfParser.ts) reads controls from the source
  bytes and restores the parent group when each group closes. It decodes byte
  runs using font and document code pages, applies Unicode fallback skips and
  collects metadata from title and author destinations. It accepts inline PNG,
  JPEG, WMF and EMF pictures from hex or binary data. Raster pictures are capped
  at 32 MiB each.
  DOC and RTF use [AbstractLegacyWordParser](../src/parsers/legacyWord/abstractLegacyWordParser.ts)
  to read the source into a single byte buffer and feed blocks lazily to the
  [chapter builder](../src/parsers/legacyWord/wordBookBuilder.ts). The builder
  bounds chapter text and block count, retains heading fragments for navigation
  within a chapter and stores each image ID once. It omits punctuation-only
  scene breaks from navigation and reads RTF metadata as the blocks arrive.
  Very large inputs and floating objects remain limitations.
- The [metafile renderer](../src/parsers/metafile/renderMetafile.ts) starts an
  offline worker on demand. It converts supported WMF and EMF records to SVG
  image assets, caps each input at 4 MiB and bounds the total work for each book.
  Unrenderable pictures are skipped and the surrounding text is preserved.
- The reader can display a placeholder for a missing or undecodable image
  when the parsed chapter retains its reference. Parsers can omit unsupported,
  invalid or otherwise discarded images before the chapter reaches the reader.
  See the [broken image preference](reader.md#preferences).
- Parsers retain supported external image references as inert
  `span[data-external-image]` markup with escaped alternative text. Supported
  sources include Markdown image syntax, EPUB HTML and SVG images, FB2 image
  links, FB3 image relationships, DOCX DrawingML and VML images, and simple
  DOC and RTF `INCLUDEPICTURE` fields. Embedded images take priority when
  supplied alongside a link. Absolute HTTPS URLs without credentials are
  eligible for [optional reader loading](reader.md#preferences). These URLs
  never become asset IDs, and imports, metadata extraction and search do
  not request them.
- PDF and DjVu share a [fixed-page parser](../src/parsers/fixedPage/abstractFixedPageParser.ts)
  that reports progress, records the physical page count and releases the
  session when parsing completes or fails. Import stores outline metadata
  without HTML chapter rows. The reader uses the same format adapters to
  open each document and closes the session when leaving it.
- Open standalone [PDF](../src/parsers/fixedPage/pdfSource.ts) from the window with the
  local PDF.js worker and OPFS byte ranges. Precache both .mjs assets plus
  the PDF.js data files the worker fetches by URL — built-in CMaps,
  standard-font data, the JPX/JBIG2/CCITT WASM decoders and the CMYK ICC
  profile — under `pdfjs/` (see the `folio-pdfjs-assets` plugin in
  [vite.config.ts](../vite.config.ts) and `pdfAssetUrls` in the parser).
  Without those bases the matching images and fonts render blank while the
  rest of the page draws, so never drop them. Map outline destinations to
  zero-based physical pages. Skip broken
  links without discarding valid children. Bound outline traversal to 65
  levels and 65,535 items. The original file must remain
  available. Documents relying on CMaps outside the bundled Adobe set or on
  JavaScript actions inside the PDF can still render incompletely. An
  encrypted PDF that actually requires a user password prompts for it only
  when PDF.js rejects the document as password protected (unencrypted files
  and files with an empty user password open silently). A correct password
  is kept in device-local storage only — never in synced metadata or the
  progress index — and is forgotten with the history entry, from book
  properties, or after a successful password change. Retry even identical
  submissions. Prompt immediately for encrypted cloud replacements, including
  during sync. Cancellation preserves the previous file and its password.
  Ship the upstream notices alongside the PDF.js data files.
- [DjVu](../src/parsers/fixedPage/djvuSource.ts) uses a dedicated worker and the scalar
  djvu-rs WebAssembly build. Keep the Vite alias and precache the local WASM.
  The decoder reads ranges of the OPFS blob. The [text source](../src/workers/djvuTextSource.ts)
  reads INFO and TXT chunks separately for OCR, skipping shared dictionaries,
  thumbnails and scan payloads. Preserve physical page order and the bitmap
  if optional text decoding fails. Multi-file editions are outside this path.
  The [outline reader](../src/workers/djvuOutline.ts) decodes the optional
  BZZ-compressed NAVM after DIRM ([DjVu v3, sections 8.3.2–8.3.3](https://www.epapyrus.jp/docs/techinfo/DjVu3Spec.pdf#page=13)).
  Convert one-based page numbers to physical indices. Read directory names
  only for named links and exclude dictionaries and thumbnails from numbering.
  The worker distinguishes a present, absent or malformed outline. Keep usable
  destinations when part of the outline is malformed. Each terminal result
  completes version 6, including a confirmed empty outline. A transient blob
  read or worker failure leaves a prior readable scan in place. A new scan
  whose pages opened successfully can be saved with no parser version and
  retry on a later open. This also restores readability if a replacement's
  prior cached bytes are missing. Cache entries from newer parser versions
  remain protected.

Follow a book from [the parser client](../src/parsers/import/client.ts) through
[the worker](../src/workers/parser.worker.ts) to [ingestion](../src/parsers/import/ingest.ts).
The [ingest runner](../src/parsers/import/runIngest.ts) calls the same ingestion
locally when generic workers are unavailable. PDF and DjVu use that local
route with their own decoder workers. The runner opens TXT and PDF prompt
channels on the main thread and transfers the TXT port for background ingestion.
[Worker transport](../src/workers/parserTransport.ts) also serves metadata
and reader requests through the same worker. Cached reparses use the
[refresh entry point](../src/parsers/refresh/cachedBook.ts), and the
[local file flow](../src/parsers/import/localFile.ts) links reading history
after an import publishes.
Keep the worker dispatcher small. Load format handlers through the
[registry](../src/parsers/registry.ts) and archive code on demand. Implementations
import [contracts](../src/parsers/core/contracts.ts) and the
[output version resolver](../src/parsers/core/parserVersion.ts) directly. Keep the registry
out of their dependency graph and concrete parsers out of the public index. Keep those
chunks available offline. [Book types](../src/types/book.ts) and the
[IndexedDB schema](../src/storage/db.ts) define the stored records.

Pass format-derived records to the [bounded writer](../src/parsers/core/boundedBookWriter.ts)
and await any write it returns before producing more records. The writer
batches up to eight chapters or 32 notes and writes each asset separately.
It can flush and read an individual staged chapter for forward links.
The import coordinator calls each registered handler's `parse` method with
cancellation and a staging key, then publishes the candidate. Completion
follows the replacement commit. The `ingest` compatibility method saves
metadata directly for its callers.

[Format descriptors](../src/parsers/core/formats.ts) supply picker suffixes,
archive eligibility and worker routing before any parser loads. Keep provider
filters separate for .7z and .rar. Add each implementation to the exhaustive
[lazy loader map](../src/parsers/core/loaders.ts). Concurrent callers share
a load and can retry after failure.

The [application prompt adapter](../src/components/parserPrompts.ts) installs
lazy TXT and PDF dialogs on startup. Noninteractive jobs do not need the adapter.
The DjVu page exposes asynchronous OCR data. The reader owns the text layer and
ignores results delivered after the page is disposed.

## Opening a book

[Scoped ZIP access](../src/parsers/archive/zipReader.ts) closes the reader after
the operation succeeds or fails. It accepts a local blob or the catalog's paged
reader so package metadata can use range requests. The
[DOCX package reader](../src/parsers/docx/docxPackage.ts) resolves internal
relationships against the containing part and looks up exact ZIP paths.
The [DOCX XML reader](../src/parsers/docx/docxXml.ts) uses fatal decoding and
rejects DOCTYPE declarations. It feeds XML in steps of at most 32 KiB and
waits for chapter batch writes between steps. Enforce limits on both declared
and inflated sizes of XML parts and referenced images. The limits are 256 MiB
for document XML, 8 MiB for auxiliary XML and 32 MiB for each image.
[EPUB reading](../src/parsers/archive/epubEntries.ts) applies its own case and
percent-encoding fallbacks. Archive entry selection separately applies filename
code pages and filters common sidecar files.

- Stream the source to OPFS through `LocalFileStore`. Keep large files as
  random-access blobs. See [cloud sync](cloud-sync.md) for resumable transfers,
  identity matching and replacement.
- Inspect ZIP and FB2.ZIP with [zip.js](../src/parsers/archive/zipArchive.ts).
  Choose Auto or a filename encoding under **Settings → Parser**. The manual
  list offers the browser-supported TXT encodings other than UTF-16 and lists
  IBM866 as CP866. The preference is stored on the current device.
  Auto honors a verified Unicode Path extra field for display. Otherwise it
  honors the ZIP UTF-8 flag and valid UTF-8, then applies the TXT scoring
  profiles to each legacy filename, including in single-book archives. The
  profiles cover a subset of the manual choices. Short or ambiguous names
  retain the CP866 or Windows-1251 fallback. Keep the original Auto path for
  member lookups and hashes. Use it as the label if the improved name changes
  the book format or collides with another member path or label. Local book
  properties show the display path after import.
  Report an empty or unsupported archive. Open a single supported book directly
  and report the outer file size in metadata and history. For multiple books,
  return a virtual directory, use the selected member's size and keep each
  `archive.zip::member` path distinct. Members share the raw archive but use
  separate hashes of the extracted books. Opening the archive still shows
  the picker after one member has been cached. Recent opens that member directly.
  Ignore common README, license, copyright and changelog TXT sidecars alongside
  FB2/EPUB books. Keep them available in text-only archives.
- [TXT](../src/parsers/txt/txtParser.ts) decodes a stream with one decoder, normalizes
  CRLF/CR to LF and escapes markup. Split at line or space boundaries where
  possible, with a hard limit of 40,960 UTF-16 units per segment. Keep surrogate
  pairs intact. Persist lengths and stable segment IDs for navigation.
  ZIP members still go through the shared archive extractor first.
- [Markdown](../src/parsers/markdown/markdownParser.ts) accepts standalone UTF-8
  `.md` and `.markdown` files up to 2 MiB. The generic parser worker loads
  GitHub Flavored Markdown support on demand. Heading levels build a nested
  outline, and same-file fragment links use stable slugs with numbered suffixes
  for duplicate headings. The outline includes up to 4,096 headings. Input
  blocks larger than 48 Ki UTF-16 units are retained as bounded literal text,
  and tables with more than 4,096 estimated cells fall back to ordinary text.
  Raw HTML is displayed as text, external links are limited to HTTP, HTTPS
  and email links. Markdown images keep their alternative text.
- The [Mermaid renderer](../src/parsers/markdown/mermaidSvg.ts) loads only for
  eligible code fences and runs in a dedicated worker with a five-second
  deadline per diagram. It attempts up to 32 diagrams per file, each at most
  4,096 UTF-16 units and 64 statements or lines. Supported types include flowcharts,
  sequence, class, state and entity relationship diagrams, and XY charts.
  The parser stages validated, self-contained SVGs as cached image assets.
  Unsupported, oversized or failed diagrams retain their source as code.
- [Detection](../src/parsers/txt/textEncoding.ts) samples up to 64 KiB in the worker.
  A BOM, UTF-16 zero-byte pattern or valid UTF-8 can identify the encoding.
  [Legacy encoding scoring](../src/parsers/txt/legacyEncodingScoring.ts) ranks
  scripts and letter pairs using built-in browser decoders.
  Guesses can be ambiguous, especially for short samples and UTF-16 without a BOM.
  Run `node scripts/compare-text-encodings.mjs` for the regression corpus and
  the recorded jschardet baseline. On interactive import, check the
  [saved choice](../src/parsers/txt/textEncodingChoice.ts) before loading the
  detector. Show the [preview](../src/components/TextEncodingDialog.tsx)
  when no confirmed choice matches the bytes.
  ZIP filename detection reuses TXT scoring profiles. TXT content has its own
  detection and saved choice.
  Run `node scripts/generate-encoding-fixtures.mjs`
  to recreate the multilingual samples under `test-books/encodings/`.
- When changing a cached TXT decoder, keep the original bytes and stage new
  segments. [Map anchors](../src/parsers/txt/textEncodingAnchors.ts) by decoding
  the same byte prefixes with both decoders. Swap segments, metadata and
  position together. If progress changes while staging, preserve the newer
  state and leave the old book intact. The [TXT replacement](../src/parsers/import/localReplacement.ts)
  also checks the matching synchronized decoder inside the publication
  transaction. Parser upgrades alone preserve the confirmation timestamp.
- [FB2](../src/parsers/fb2/fb2Parser.ts) uses a tolerant SAX stream. Never build a
  whole-book DOM. The [tokenizer](../src/parsers/xml/tolerantTokenizer.ts) skips
  comments and emits CDATA incrementally. The
  [stream parser](../src/parsers/tolerantXmlStream.ts) closes incompatible open
  elements before a new FB2 block, including across description, body, note and
  binary boundaries. Recovery keeps compatible nested sections, inline markup
  and unrecognized extension elements. In a notes body, a new section ID after
  an unclosed content block can identify a missing note section close.
  Separate handlers collect [description metadata](../src/parsers/fb2/description.ts)
  and [notes](../src/parsers/fb2/notes.ts) and decode
  [base64 assets](../src/parsers/fb2/binary.ts) in chunks. Release each image's
  buffers after forming its blob. Import and cover extraction ignore stray Base64
  characters and recover complete bytes between padding markers. Keep image
  references in reading order, including the cover, so the browser can try
  decoding the recovered data. Failed cover decoding leaves no thumbnail and
  uses the normal no-cover view.
  The [section handler](../src/parsers/fb2/sections.ts)
  turns rendered content into chapters and tracks their lengths and TOC entries.
  [Markup handling](../src/parsers/fb2/markup.ts) assigns block markers for navigation.
  The tokenizer pauses on a writer batch, even in the middle of an input chunk
  or a series of recovered closing tags. Await each `write()` before writing
  the next chunk or calling `close()`, and await `close()` before using the output.
- [EPUB](../src/parsers/epub/epubParser.ts) uses the shared parser template for
  initial open. The [package reader](../src/parsers/epub/package.ts) reads the
  container and OPF. The [spine](../src/parsers/epub/spine.ts) estimates chapter
  weights from ZIP entry sizes. [Navigation](../src/parsers/epub/navigation.ts)
  reads NAV or NCX, with a spine-based fallback, and the
  [cover reader](../src/parsers/epub/cover.ts) writes only the selected cover.
  Reject new imports and replacements with no usable linear spine entries
  before reading navigation or the cover. A rejected replacement preserves the
  previous readable edition.
  Defer body XHTML and images. On a chapter cache miss, the
  [deferred reader](../src/parsers/epub/chapter.ts) inflates the chapter and uses
  the [XHTML sanitizer](../src/parsers/epub/sanitizeXhtml.ts) to preserve safe
  HTML, block markers and fragments while collecting notes and image references.
  [The chapter loader](../src/reader/chapterLoader.ts) shares in-flight
  work per edition and chapter. Prefetch one neighbor at a time and replace the
  queued target on rapid navigation. Each [deferred write](../src/storage/replacement/deferred.ts)
  verifies the edition in its transaction. Store images individually and commit
  notes with their chapter. A new generation invalidates requests even when a
  repair leaves the parser version and raw file unchanged.
- [Cover extraction](../src/parsers/metadata/coverExtraction.ts) reads the
  referenced FB2 binary, EPUB image or FB3 cover directly for thumbnails.
  The FB3 cloud catalog and cover extractor share the package reader.
  These lightweight paths run in the parser worker and can run locally
  if workers are unavailable.
- [Refresh decisions](../src/parsers/refresh/decision.ts) use the live cached
  edition. A verified new source takes priority. A stored parser version below
  the installed version or a missing version can trigger an upgrade. Upgrade,
  missing or invalid eager chapters, and a newer matched TXT
  preference can share one parse from the retained raw file. Ordinary opens
  check eager chapter coverage by indexed keys and read the starting chapter.
  Later chapter loads can request a repair. Cold EPUB body rows and fixed-page
  chapter rows can be absent. A newer cached parser version blocks automatic
  replacement and deferred parser writes.
  A local stream is written once to a unique key. Only completed files are
  eligible for quota retries. [Publication](../src/parsers/import/localReplacement.ts)
  keeps the old source, chapters and history on failure. Protect all members of
  either archive during eviction. Dismissing the picker releases an unowned file.

### Parser output versions

The [counter graph](../src/parsers/core/versions.json) defines the installed
output versions independently of the class hierarchy. The
[resolver](../src/parsers/core/parserVersion.ts) sums reachable IDs once per
format, even when multiple shared mechanisms use the same ancestor. For
example, EPUB uses XML through both language handling and XML package
processing. The base is 5. FB3, EPUB, RTF and DjVu each add 1. FB2, Markdown
and DOC each add 2. DOCX adds 4. The shared legacy Word counter adds 1 to
DOC and RTF. On reopen, retained sources with older parser versions are
reparsed, including EPUB packages whose chapters will be rebuilt on demand.

For an unchanged v5 DjVu with cached bytes and a valid physical page count,
the [outline migration](../src/parsers/fixedPage/djvuMigration.ts) promotes a populated,
validated TOC marked checked in the legacy metadata. Other v5 outlines
require an outline-only worker request. Both paths update metadata in one
guarded transaction, remove the legacy flag and preserve the reading position,
bookmarks and cloud identifiers. A transient failure keeps the prior TOC and
version for a later retry. Other stale transitions use the full staged parser.
Use a partial migration only when it covers the exact transition and all work
needed for that edition. Missing raw data defers the local upgrade. Parser
age alone never triggers a download.

Raise the narrowest counter whose saved output changes. Use the base for
all formats, a shared counter for a family or composed mechanism, and the
format counter for an individual change. A change to EPUB-only stored chapter
output raises `epub`. Changed package output shared by EPUB and DOCX raises
`xmlPackage`. Raising it from 0 to 1 would also affect FB3.
Changed HTML escaping shared by reflowable formats raises `html`.
Catalog-only changes and output-preserving refactors keep their counters.
Keep IDs stable and counters monotonic. Add new shared nodes at zero and
link their consumers. Update the independent expected totals and affected
format sets in [version tests](../src/parsers/tests/versions.test.ts). See the
[local and CI checks](quality.md#parser-output-compatibility).

A failed or canceled refresh discards the candidate and retains the previous
edition and its version. Builds with the forward-version guards defer
automatic replacement, repair and deferred writes for editions produced by a
newer parser. In such a build, a newer EPUB edition can display its cached
chapters. Uncached chapters require a build with a compatible parser. To correct
published output, ship the correction with a higher counter for the affected
output.

## Restoring a position

Use [the anchor helpers](../src/reader/anchor.ts) across modes and layout
changes. Keep stable chapter identifiers and `data-block` markers. A saved
`ReadingAnchor` includes up to 20 characters on either side of the offset,
the book percentage and a timestamp. A visual page number changes with layout.

1. Resolve the chapter ID, trying a case-insensitive match next. Fall back to
   the saved chapter index clamped to the current book.
2. Check the block and character offset against the saved text. If text moved,
   search that chapter for both snippets together, then for a partial match.
   For both scroll and page layout, measure the character at the resolved
   offset. A collapsed caret at a line wrap can belong to the preceding line.
3. Fall back to the clamped offset in the saved block or the chapter start.
   During replacement, prefer the full saved text in another chapter over
   a partial match in a section whose ID was reused. If the chapter and
   its text are missing, preserve the original anchor for a later edition.

[Replacement preparation](../src/sync/replacement/positions.ts) reads cached
chapters one at a time, without loading missing EPUB bodies. TXT limits reads
to referenced segments. Physical pages are clamped without opening the file.
Moving a bookmark preserves its ID, creation time and annotation. An incoming
position already tagged with the new content hash skips conversion.

## Temporary editions

[Staging](../src/storage/replacement/stage.ts) starts with a private key before
the first write. Archive member selection keeps that key. The owner can discard
the attempt without removing a borrowed source. Cloud replacements protect all
owners of the previous file during quota recovery. Web Locks allow a later job
to recover interrupted attempts while skipping active tabs. Without Web Locks
normal disposal still works, but a crashed tab may leave hidden data behind.

Cancel staged ingestion by worker job ID. Keep the stage until the worker
reports completion or stops. Direct parsing observes the same abort signal.
FB2 waits for the current write to settle before the stage can be discarded.
Only successful publication reports 100 percent to the caller.

## Replacement transaction

[Publication](../src/storage/replacement/commit.ts) checks the live edition
inside the write transaction. A successful swap assigns a new local
`cacheGeneration` even for identical bytes at the same parser version.
Capture the original metadata before staging. A missing generation is valid
for an older record. Preserve concurrent pin and access changes. If remapping
positions, pass the unmodified state snapshot and the prepared result together.
A mismatch or cancellation aborts the swap. Only release the returned raw key
after the transaction completes.

## Cache ownership and eviction

- Use [the platform storage API](../src/platform/types.ts) for quota estimates
  and persistence requests. Distinguish browser storage usage from the library's
  book payload total. Update access time and pin status atomically on existing
  records so late writes cannot resurrect an evicted book.
- [The cache manager](../src/storage/cacheManager.ts) enforces the soft limit
  by evicting least recently opened unpinned books first. Protect the active
  operation's book. On quota errors, evict one eligible book at a time,
  retrying after each eviction. Protect both records during duplicate cleanup.
  Keep the existing copy if no eligible eviction can free enough space. Pinned eviction
  requires an explicit last-resort fallback and a warning.
- Eviction clears derived chapters, notes and assets. Release the raw OPFS file
  only when the last owner is gone, including after a synced history deletion.
  Keep history and [cover thumbnails](../src/storage/coverThumbnails.ts) across
  cache removal. Remove thumbnails on history deletion or app reset.
- Store covers locally by book ID with a source path lookup. Generate lossy
  thumbnails up to 160 × 240 pixels, WebP with JPEG fallback. Never put them
  in sync history or download a cloud book solely for its cover.

## Regression checks

The watchdog runs generated parser fixtures alongside the archive, FB2, EPUB,
and cache refresh integration suites. The [FB2 corpus suite](../src/parsers/fb2/fb2Corpus.test.ts)
skips each optional local book when its file is absent. Use
`npm test -- src/parsers` to run the parser suites on their own.

Use `npm run gen:test-books` for synthetic fixtures. For mobile memory checks,
also use a real image-heavy EPUB of at least 275 MB. Verify the last chapter
of an 8+ MB text FB2, uncached EPUB navigation, offline reopen, and restoration
after inserting a chapter. Exercise eviction of one of two archive members and
reopening a corrected file after a failed replacement. Keep local fixtures
under ignored `test-books/`.

Compare the current parser tree with the pre-refactor revision `bb8a159`
using the [library comparison](../scripts/compare/run.mjs). Run it with
Node 26, Git, tar and installed dependencies in a checkout containing the
baseline commit. Inputs stay local. Reports may contain paths and text excerpts.

```powershell
node scripts/compare/run.mjs F:\webdav\Books --jobs 4
```

The runner scans subdirectories, reads each source once per comparison and
compares eager records and deferred content, including every supported ZIP
member. It writes a fresh ignored `test-results/library-compare-*` directory
with a `files.jsonl` checkpoint and a `summary.json` coverage report. The
checkpoint records source and parser identities, timings, archive routes
and a bounded excerpt around differences. Inspect failures, output differences
and confirmed slowdowns in stdout or the checkpoint. The timer around the
format method (`parserMs`) covers the old `ingest` or current `parse` call,
including writes inside it. Whole import (`ms`) also includes ZIP handling
and publication. EPUB chapter reads (`lazyMs`) are separate. PDF and DjVu
comparisons cover import, not page rendering. Both variants use a fresh
in-memory IndexedDB, so these figures measure Node performance.
Initial candidates at least 30% and 20 ms slower
are confirmed with three successful alternating pairs in the same worker.
Up to four workers confirm different files concurrently. A comparison with
unreadable sources or failed confirmations leaves coverage marked incomplete.

Use the [parser benchmark](../scripts/compare/bench.mjs) with a complete
checkpoint and its companion `summary.json`. Pass a local copy of the same
library. The benchmark verifies each selected source against its checkpoint
SHA-256 before parsing.

```powershell
node scripts/compare/bench.mjs path/to/books test-results/library-compare-EXAMPLE/files.jsonl
node scripts/compare/bench.mjs path/to/books test-results/library-compare-EXAMPLE/files.jsonl --variants all
```

The benchmark selects up to three successful, output-equivalent books per
format. It ranks confirmed parser delays first, confirmed import delays
second, and observed parser delays third. Each group is sorted by delay in
milliseconds. Single-book ZIPs count toward the member's format. The report
counts multi-member archives separately because their checkpoint timings
cover the whole archive. It records formats with fewer than three comparable
files and counts observed ties and speedups.

The default pair compares the old revision and working tree with esbuild.
`--variants all` adds four Terser variants of the working tree. The
`off` variant disables explicit inlining, single-use function reduction and
variable reduction. The `single` variant enables function and variable
reduction with `inline: 0`. The `short` and `inline` variants keep those
reductions and set `inline: 1` and `inline: 3` respectively. Level 1 permits
inlining simple functions. Level 3 also permits functions with arguments
and local variables. Terser applies these options as optimizer heuristics.

Compare `single`, `short` and `inline` to isolate the inline setting. Comparing
with `off` also measures changes in variable reduction. TypeScript has no
force-inline compiler option. Terser recognizes `/*@__INLINE__*/` before a
call if the annotation survives earlier transforms. Inspect emitted worker
code and measure runtime before relying on any annotation.

The parser gets preloaded book bytes and retains output records by reference
in memory. Outer ZIP extraction, output digesting, IndexedDB writes and
publication are outside the measurement. EPUB timings cover initial import
only. After one warmup per variant, timed rounds rotate variant order
and compare normalized output hashes. `--samples` defaults to twelve rounds.
It accepts at least ten rounds and must be a multiple of the variant count.

Each run writes `report.json` under an ignored
`test-results/parser-bench-*` directory. It contains raw samples and
per-file medians and ranges, paired differences relative to current esbuild,
and the median and range of file medians per format. Selected paths are
local to the report. The report also records the Git HEAD, tool versions,
and hashes of emitted parser and DjVu worker bundles. These Node figures
measure the parser call. Use
production Vite builds to measure shipped chunk sizes and browser behavior.

## Adding a format

1. Add the [book type](../src/types/book.ts) and a
   [descriptor](../src/parsers/core/formats.ts) with suffix aliases, ZIP member
   eligibility and dedicated-worker routing. Check the picker and cloud
   discovery separately. Decide whether the reader needs chapter rows, lazy
   chapter requests or physical pages. Wire navigation and controls to those
   capabilities. For lazy or fixed-page formats, update `hasEagerChapters`
   in the [chapter loader](../src/reader/chapterLoader.ts) and `inspectChapters`
   in the [cache checks](../src/parsers/refresh/chapters.ts) as needed.
2. Extend the appropriate parser base. Implement `parseBook` for a direct
   subclass or the family-specific hooks for a shared base. Use bounded
   writes and let the staged `parse` entry point run the lifecycle.
   Add a stable node to the [output counter graph](../src/parsers/core/versions.json)
   and link only dependencies that affect saved output.
3. Add a literal dynamic import to the
   [loader map](../src/parsers/core/loaders.ts). Use the generic parser
   worker with its direct fallback, or route from the window to a dedicated
   decoder worker. Use the [worker protocol](../src/workers/parserProtocol.ts)
   for any new generic worker requests and keep UI prompts on the main thread.
4. Include the emitted chunks, worker scripts and runtime assets in the
   [production precache](../vite.config.ts). Verify import and reopen offline
   after service worker activation under a subpath. Check
   that discovery loads no handler and opening the book loads only what it uses.
5. Add generated fixtures for output, cancellation and failed replacement.
   Extend [discovery tests](../src/parsers/tests/discovery.test.ts), version
   tests and ZIP tests where applicable. Update the owning guides and run
   the [quality gates](quality.md), watchdog tests, typecheck, build and
   bundle analysis. The [Pages workflow](../.github/workflows/deploy-pages.yml)
   checks format changes in CI.
