import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const VERIFY_SAMPLE_SPECS = [
  {
    label: 'Reference #1 — LEE JUNGMIN EPUB',
    matchSub: 'LEE JUNGMIN - Хвала Орку!',
    expectedChapterTitle: 'Том 1 Глава 101 Как стать магом (Часть 1)',
    expectedAlPos: 1300822,
    expectedPercent: '43.2%',
  },
  {
    label: 'Reference #2 — Безымянный раб 10 FB2.ZIP',
    matchSub: '10_Великие_Спящие_Эпилог_2_Безымянный_раб_10',
    expectedChapterTitle: 'Глоссарий',
    expectedAlPos: 1332306,
    expectedPercent: '92.55%',
  },
  {
    label: 'Reference #3 — 2. Воплощение FB2',
    matchSub: '2. Воплощение.fb2',
    expectedChapterTitle: 'Глава 13',
    expectedAlPos: 267101,
    expectedPercent: '43.88%',
  },
];

export function formatIsoLocal(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function logImportPlan({ args, scans, matches, targetPairs }) {
  const { rlistScan, syncScan, diskIndex } = scans;
  const { rlistMatchedCount, unmatchedRlist, syncFallbackMatchedCount, unmatchedBooks } = matches;
  console.log(
    `[import-alreader] RLIST DB (${rlistScan.dbPath ?? 'none'}): ${rlistScan.entries.length} entries (${rlistMatchedCount} matched on disk, ${unmatchedRlist.length} unmatched).`
  );
  console.log(
    `[import-alreader] Sync files: ${syncScan.totalRawSyncFiles} raw -> ${syncScan.uniqueBases} unique bases (${syncFallbackMatchedCount} extra FB2/EPUB matched outside RLIST, ${syncScan.unsupportedEntries.length} unsupported-format stubs).`
  );
  console.log(
    `[import-alreader] Indexed ${diskIndex.candidates.length} files under ${diskIndex.absRoot}.`
  );
  console.log(
    `[import-alreader] Processing ${targetPairs.length} matched book(s) + ${args.verifySamples ? 0 : syncScan.unsupportedEntries.length} stub(s) (${unmatchedBooks.length} unmatched sync entries)...`
  );
}

function buildSampleReports(exported) {
  const sampleReports = [];
  for (const spec of VERIFY_SAMPLE_SPECS) {
    const hit = exported.find((e) => e.diagnostics.relPosix.includes(spec.matchSub));
    if (!hit) {
      sampleReports.push(`${spec.label}: NOT MATCHED / MISSING`);
      continue;
    }
    const a = hit.progressEntry.anchor;
    sampleReports.push(
      [
        `${spec.label}`,
        `  File: ${hit.diagnostics.relPosix}`,
        `  bookId: ${hit.bookId} | sourceUri: ${hit.progressEntry.sourceUri}`,
        `  Last read: ${hit.diagnostics.lastReadIso} | Sync file: ${hit.diagnostics.syncFileName}`,
        `  AlReader offset: ${hit.diagnostics.alPos}/${hit.diagnostics.alTotal} (${spec.expectedPercent}) | Folio body: ${hit.diagnostics.folioBodyChars} chars (+${hit.diagnostics.footnotesChars} footnote chars)`,
        `  Resolved chapter [${a.chapterIndex}] (${a.chapterId}): "${hit.diagnostics.chapterTitle}"`,
        `  Anchor: blockIndex=${a.blockIndex}, charOffset=${a.charOffset}, globalPercent=${a.globalPercent}%`,
        `  contextBefore: ${JSON.stringify(a.contextBefore)}`,
        `  contextAfter:  ${JSON.stringify(a.contextAfter)}`,
        `  Block excerpt: ${JSON.stringify(hit.diagnostics.blockText.slice(0, 140))}`,
      ].join('\n')
    );
  }
  return sampleReports;
}

function buildReportText(args, scans, matches, conversion, sampleReports) {
  const { rlistScan, syncScan, diskIndex } = scans;
  const { rlistMatchedCount, unmatchedRlist, syncFallbackMatchedCount, unmatchedBooks } = matches;
  const { exported, exportedStubsDiagnostics, parseErrors } = conversion;
  const yearCounts = new Map();
  for (const item of exported) {
    const yr = item.progressEntry.t
      ? String(new Date(item.progressEntry.t).getFullYear())
      : 'unknown';
    yearCounts.set(yr, (yearCounts.get(yr) ?? 0) + 1);
  }
  const yearSummary = Array.from(yearCounts.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([yr, cnt]) => `${yr}: ${cnt}`);

  const reportLines = [
    '=== AlReader -> Folio Reader Import Report ===',
    `Generated: ${new Date().toISOString()}`,
    `AlReader dir: ${path.resolve(args.alreaderDir)}`,
    `AlReader DB:  ${rlistScan.dbPath ?? '(not found — fell back to sync/ mtime)'}`,
    `Books root:   ${diskIndex.absRoot}`,
    `Output dir:   ${path.resolve(args.outDir)}${args.dryRun ? ' (DRY RUN — no files written)' : ''}`,
    '',
    `RLIST entries (alreader.db):      ${rlistScan.entries.length} (${rlistMatchedCount} matched on disk, ${unmatchedRlist.length} unmatched)`,
    `Raw sync/ files found:            ${syncScan.totalRawSyncFiles} (${syncScan.uniqueBases} unique bases; ${syncFallbackMatchedCount} extra FB2/EPUB matched outside RLIST)`,
    `Disk files scanned:               ${diskIndex.candidates.length}`,
    `Matched FB2/EPUB + stubs exported:${exported.length} (${exportedStubsDiagnostics.length} stub entries)`,
    `Unmatched FB2/EPUB sync entries:  ${unmatchedBooks.length}`,
    `Parse errors / multi-archives:    ${parseErrors.length}`,
    '',
    '--- Exported History by Year ---',
    ...yearSummary,
    '',
    '--- Reference Book Anchor Verification ---',
    ...sampleReports,
    '',
    '--- Exported Unsupported-Format Stub Entries ---',
    ...(exportedStubsDiagnostics.length > 0
      ? exportedStubsDiagnostics.map(
          (s) =>
            `${s.relPosix} (.${s.format}, ${s.percent}%, matchedOnDisk=${s.matchedOnDisk}, sync=${s.syncFileName})`
        )
      : ['(none)']),
    '',
    '--- Unmatched FB2/EPUB Sync Entries ---',
    ...(unmatchedBooks.length > 0
      ? unmatchedBooks.map(
          (u) =>
            `${u.baseName} (sync=${u.syncFileName}, pos=${u.alPos}, lastRead=${formatIsoLocal(u.mtimeMs)})`
        )
      : ['(none)']),
    ...(parseErrors.length > 0 ? ['', '--- Parse Errors ---', ...parseErrors] : []),
  ];

  return reportLines.join('\n') + '\n';
}

export function reportImport(args, scans, matches, conversion) {
  const { exported } = conversion;
  const sampleReports = buildSampleReports(exported);
  if (args.verifySamples) {
    console.log('\n=== Reference Sample Verification ===\n');
    console.log(sampleReports.join('\n\n'));
    return;
  }

  const reportText = buildReportText(args, scans, matches, conversion, sampleReports);
  if (args.dryRun) {
    console.log(reportText);
    return;
  }

  const absOut = path.resolve(args.outDir);
  fs.mkdirSync(absOut, { recursive: true });
  fs.rmSync(path.join(absOut, 'recent.json'), { force: true });
  fs.rmSync(path.join(absOut, 'states'), { recursive: true, force: true });

  const progressIndex = exported.map((e) => e.progressEntry);

  fs.writeFileSync(
    path.join(absOut, 'progress-index.json.gz'),
    zlib.gzipSync(Buffer.from(JSON.stringify(progressIndex), 'utf8'))
  );
  fs.writeFileSync(path.join(absOut, 'import-report.txt'), reportText, 'utf8');

  console.log(
    `[import-alreader] Exported ${exported.length} books into ${absOut} (progress-index.json.gz, import-report.txt).`
  );
}
