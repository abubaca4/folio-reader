# AlReader Data Format & Folio Reader Migration Specification

Reverse-engineered from `./alreader-import/` against `F:\Разное\BOOKS` and Folio Reader's FB2/EPUB parsers.

## 1. Directory Inventory (`./alreader-import/`)

| File / Folder | Format | Contents & Purpose |
| --- | --- | --- |
| `alreader.ab` → `adb-extracted/apps/com.neverland.alreader/db/alreader.db` | Android ADB backup (`24`-byte header + `zlib` tar) → SQLite 3 | **Authoritative Recent Books DB**: `RLIST` (`289` entries with real `2021-07-25`–`2026-12-05` `DF` last-read timestamps, exact `FNAME` paths, `POS` & `SZ`), `BLIST` (`0` rows). |
| `sync/<name>.<hex>` | UTF-8 text (17–25 B) | Fallback per-book reading position snapshots (`623` files covering `311` unique sanitized filenames; useful for books outside `RLIST`, though file `mtime`s reset to the phone-copy timestamp `2026-11-09` for untouched older files). |
| `sync/cites/` | Directory | Bookmark/quote sync directory (`0` files in this export). |
| `catalogAR.db` | SQLite 3 | AlReader device library catalog (`listall`: `5,416` books, `libstate`: `1` row). |
| `favorAR.db` | SQLite 3 | Favorites & bookmarks (`FAVORLIST`: `3` rows, `BOOKMARKLIST`: `236` bookmarks). |
| `aliases.utf8.txt` | UTF-8 BOM text (1.65 MB) | `KEY=Canonical Author Name` mapping table used by AlReader's catalog indexer. |
| `1_1`–`1_4` | Atom XML | Cached OPDS feed responses (Flibusta new books catalog). |
| `backup/*.alrbackup` | UTF-16BE INI/len-prefixed text | App profile & UI skin settings backups (`last-config.alrbackup`, etc.; contains `PROFILE_SKIN*`, OPDS URLs, no reading history). |

## 2. SQLite Schemas

### `alreader.db` (Inside `alreader.ab` — Primary History & Timestamp Source)
Unpacked from `alreader.ab` (24-byte `ANDROID BACKUP\n5\n1\nnone\n` header followed by raw `zlib`-compressed `tar` stream) into `adb-extracted/apps/com.neverland.alreader/`:
- **`RLIST`** (`289` rows spanning `2021-07-25T20:49:09Z` through `2026-12-05T19:57:27Z`):
  - Schema: `_ID INTEGER PRIMARY KEY, FNAME TEXT, CP INTEGER, POS INTEGER, SZ INTEGER, TM INTEGER, TP INTEGER, DF INTEGER, R1 INTEGER, R2 TEXT, R3 TEXT`.
  - `FNAME`: Full Android storage path:
    - Plain file: `/storage/emulated/0/Books/Сергей Плотников/Последний экзорцист/2. Воплощение.fb2`
    - FB2 inside ZIP: `/storage/emulated/0/Books/.../10_...fb2.zip:/10_...fb2`
    - EPUB: `/storage/emulated/0/Books/ranobe/LEE JUNGMIN - Хвала Орку! (Новелла).epub:/EPUB/package.opf:/LEE JUNGMIN - Хвала Орку! (Новелла).epub`
  - `POS` / `SZ`: Authoritative AlReader character offset and total character length `alTotal`.
  - `DF`: Real last-read timestamp in UTC milliseconds (`2021`: 3, `2022`: 41, `2023`: 15, `2024`: 58, `2025`: 73, `2026`: 99).
  - `R2`: Short filename (`basename`), useful as a secondary fallback key.
- **`BLIST`** (`0` rows in this backup): Schema `_ID, BOOKID, BNAME, BODY, POS, SZ, DF, R1, R2, R3` (app-internal bookmarks).
- **`sp/com.neverland.alreader_preferences.xml`**: SharedPreferences XML (`LIBPATH`, `TTSTIMER`, `ALLNETLIB`).

### `catalogAR.db`
- **`listall`** (`5,416` rows — library index, NOT read state):
  - Key columns: `id`, `lang`, `author`, `series_name`, `series_num`, `title`, `file_name` (Android path, e.g. `/storage/emulated/0/Books/.../foo.fb2.zip:/inner.fb2` or `/storage/emulated/0/Books/ranobe/bar.epub:/EPUB/package.opf`), `file_size`, `file_type` (`1` = FB2 / FB2.ZIP, `2` = EPUB, `4` = RTF/other, `5` = TXT), `book_year`, `dt` (Unix ms file timestamp on device).
- **`libstate`** (`1` row): Library UI filter state.

### `favorAR.db`
- **`FAVORLIST`** (`3` rows): Columns `_ID, FNAME, PNAME, CP, POS, SZ, TM, TP, DF, R1, R2, R3` (OPDS root + pinned downloads).
- **`BOOKMARKLIST`** (`236` rows): Columns `_ID, FNAME, PNAME, BNAME, CP, POS, SZ, DF, R1`:
  - `FNAME`: Book path on Android.
  - `PNAME`: `"Author • Title"`.
  - `BNAME`: Quoted text snippet at the bookmark.
  - `POS` / `SZ`: AlReader character offset and total character length.
  - `DF`: Unix ms timestamp when bookmark was created.

## 3. Reading Position & Timestamp Resolution (`RLIST` First, `sync/` Fallback)

### Precedence Rules
1. **Primary (`alreader.db` → `RLIST`)**: When extracted/present, every `RLIST` row provides the exact device relative path (`FNAME` stripped of `/storage/emulated/0/Books/` or `/storage/sdcard*/Books/` and `:/...` suffixes), exact `POS`, exact `SZ` (`alTotal`), and real historical `DF` timestamp (`2021–2026`). This also recovers books present in `RLIST` that lack a `sync/` file.
2. **Fallback (`sync/<name>.<hex>`)**: Used only for books **outside** `RLIST` (older books rotated out of `RLIST` or non-book stub files like `.docx`/`.txt`/`.log`), falling back to the snapshot's filesystem `mtime` and parsed `alTotal`.

### `sync/` Payload Format
Each file inside `sync/` contains a single ASCII string of `17–25` bytes with **no embedded timestamp**:

```text
#<deviceId>#<charPos>
```

- Observed device IDs: `2827944483864060` (16 digits), `2829781458697528`.
- `<charPos>`: Non-negative integer UTF-16 character offset inside AlReader's flat rendered text buffer (including `<body name="notes">` appended at the end for FB2).
- **Timestamp source**: The file's filesystem `mtime` (converted to UTC Unix milliseconds).

### Filename Encoding
Every file in `sync/` follows:

```text
<sanitized_book_name>.<sizeHex><alTotalCharsHex>
```

1. **`<sanitized_book_name>`**:
   - Derived from the inner `.fb2` entry name (for `.fb2.zip`/`.zip`) or the `.epub`/`.fb2` filename.
   - Lowercased with every character outside Unicode alphanumeric, `.`, and `_` replaced by `_` (e.g., `"LEE JUNGMIN - Хвала Орку! (Новелла).epub"` → `"lee_jungmin___хвала_орку___новелла_.epub"`).
2. **`<sizeHex>`**:
   - Uncompressed byte size (hex) of the book file (`0x14a6d9` = `1,353,433` B for uncompressed `2. Воплощение.fb2`; `0x2ec617` = `3,065,367` B for the inner `.fb2` inside `10_Великие_Спящие...fb2.zip`; `0x5a4b18` for EPUB uncompressed text/document payload).
3. **`<alTotalCharsHex>`** (trailing 5–6 hex digits):
   - Total character count `alTotal` of AlReader's flat rendered text buffer.
   - Example: `0x2df20a` = `3,011,082`, `0x15f780` = `1,439,616`, `0x949f9` = `608,761`.
4. **Multiple snapshots per book**:
   - Ongoing web serials (e.g., `08_iskra_svobody_8.fb2.*`, `03_pervoe_kope.fb2.*`) accumulate multiple `sync/` files as chapters are appended and `<sizeHex><alTotalCharsHex>` grows.
   - Export deduplication groups `sync/` files by `<sanitized_book_name>` and selects the snapshot with the latest `mtime` (breaking ties by highest `<charPos>`, preferring exact file size match if present).

### AlReader Status Bar Metric Formula
Observed status line `PP.PP% X/Y`:
- `X = ceil(charPos / 1024)` (in 1 KiB-character units)
- `Y = ceil(alTotalChars / 1024)`
- `PP.PP% = round((charPos / alTotalChars) * 100, 2)`

## 4. Offset Mapping to Folio Reader (`ReadingAnchor`)

AlReader counts rendered `[data-block]` text characters across the main book body **plus** all `<body name="notes">` footnote text appended at the end of FB2 files, whereas Folio Reader keeps `<body name="notes">` in IndexedDB `footnotes` outside `chapters`:

- Let `folioBodyChars` = sum of `textContent.length` over all rendered `[data-block]` elements in Folio Reader's chapters `0 .. chapterCount - 1`.
- Let `footnotesChars` = sum of `textContent.length` over Folio Reader's extracted `footnotes` (`0` for EPUB or FB2 without notes).
- Estimated main-body end in AlReader coordinates:
  - `alBodyEnd = footnotesChars > 0 && alTotal > folioBodyChars ? Math.max(folioBodyChars, alTotal - footnotesChars) : alTotal`.
- Mapping `charPos` → `targetBodyChar`:
  - Because `footnotes` appear **after** the main body in AlReader, character offsets inside the main body match Folio Reader 1:1 when `|folioBodyChars - alBodyEnd| / alBodyEnd < 0.05` (`targetBodyChar = Math.min(folioBodyChars, charPos)`), only scaling proportionally if an edition difference exceeds 5%.
  - Global reading percentage inside Folio Reader is `round((targetBodyChar / folioBodyChars) * 10000) / 100`, reflecting progress over main chapters cleanly without trailing footnote skew.
  - Resolving `targetBodyChar` locates the exact `chapterIndex` (`chapterId`), `blockIndex`, `charOffset`, and `±20` char `contextBefore` / `contextAfter` directly inside Folio's DOM block structure.

## 5. Verification Against Ground-Truth Reference Books

| Book | `sync/` File (`charPos` / `alTotal`) | AlReader Status | Folio Resolved Anchor |
| --- | --- | --- | --- |
| `ranobe/LEE JUNGMIN - Хвала Орку! (Новелла).epub` | `1,300,822` / `3,011,082` (`2026-12-05 02:56`) | `43.2% 1271/2941` | `ch[100]` (`EPUB/74ce8a75bff642da92ec73f7bc5c86ff.html`, `"Том 1 Глава 101 Как стать магом (Часть 1)"`), `blockIndex: 2` (`"– О, Крокта. Долго же тебя на этот раз не было, точка."`) |
| `Виталий Зыков/Дорога домой/10_Великие_Спящие_Эпилог_2_Безымянный_раб_10.fb2.zip` | `1,332,306` / `1,439,616` (`2026-12-05 01:50`) | `92.55% 1302/1406` | `ch[22]` (`sec-22`, `"Глоссарий"`), `blockIndex: 2` (`"ПРИЛОЖЕНИЕ\nКраткий справочник по географии, истории, странам и народам Торна..."`) |
| `Сергей Плотников/Последний экзорцист/2. Воплощение.fb2` | `267,101` / `608,761` (`585,037` body + `23,326` notes) | `43.88% 261/595` | `ch[15]` (`sec-15`, `"Глава 13"`), `blockIndex: 3` (2 short paragraphs after `"Есть такой дурацкий бородатый анекдот."`), `globalPercent: 45.66%` (body-only) |
