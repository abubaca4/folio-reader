#!/usr/bin/env node
/**
 * Standalone AlReader -> Folio Reader (`.cloudreader/`) Migration Tool
 *
 * Reads AlReader sync positions (`sync/`), bookmarks (`favorAR.db`), and optional catalog hints
 * (`catalogAR.db`), matches them to actual book files in `--books-dir`, parses each matched book
 * with Folio Reader's real FB2/EPUB parsers, maps AlReader character offsets to resilient Folio
 * Reader `ReadingAnchor`s, and emits `.cloudreader/` files into `--out-dir`.
 *
 * Usage:
 *   node scripts/import-alreader.mjs --alreader-dir ./alreader-import --books-dir "F:\Разное\BOOKS" --out-dir ./alreader-export
 *   node scripts/import-alreader.mjs --verify-samples
 *   node scripts/import-alreader.mjs --dry-run
 */
import 'fake-indexeddb/auto';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFolioBridge } from './alreader-bridge.mjs';
import { indexBooksDirectory } from './alreader/bookIndex.mjs';
import { convertImportBooks } from './alreader/conversion.mjs';
import { createDiskBackedFileStore } from './alreader/fileStore.mjs';
import {
  readAlReaderBookmarks,
  readAlReaderHistoryDb,
  readAlReaderSyncFiles,
} from './alreader/history.mjs';
import { matchImportBooks } from './alreader/matching.mjs';
import { logImportPlan, reportImport, VERIFY_SAMPLE_SPECS } from './alreader/report.mjs';

function parseCliArgs(argv) {
  const valueOptions = new Map([
    ['--alreader-dir', 'alreaderDir'],
    ['--alreader-db', 'alreaderDb'],
    ['--books-dir', 'booksDir'],
    ['--out-dir', 'outDir'],
  ]);
  const flags = new Map([
    ['--dry-run', 'dryRun'],
    ['--verify-samples', 'verifySamples'],
    ['-h', 'help'],
    ['--help', 'help'],
  ]);
  const args = {
    alreaderDir: './alreader-import',
    alreaderDb: '',
    booksDir: 'F:\\Разное\\BOOKS',
    outDir: './alreader-export',
    dryRun: false,
    verifySamples: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const option = valueOptions.get(token);
    const flag = flags.get(token);
    if (option && argv[i + 1]) {
      args[option] = argv[++i];
    } else if (flag) {
      args[flag] = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${token}`);
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node scripts/import-alreader.mjs [--alreader-dir ./alreader-import] [--books-dir "F:\\Разное\\BOOKS"] [--out-dir ./alreader-export] [--dry-run] [--verify-samples]'
    );
    process.exit(0);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-alreader-'));
  const win = new Window();

  try {
    const [bridge, syncScan, diskIndex, rlistScan] = await Promise.all([
      buildFolioBridge(build, tempDir),
      Promise.resolve(readAlReaderSyncFiles(args.alreaderDir)),
      indexBooksDirectory(args.booksDir),
      Promise.resolve(readAlReaderHistoryDb(args.alreaderDir, args.alreaderDb)),
    ]);
    const bookmarksMap = readAlReaderBookmarks(args.alreaderDir);

    const fileStore = createDiskBackedFileStore();
    bridge.setPlatformFileStore(fileStore);

    const scans = { rlistScan, syncScan, diskIndex };
    const matches = matchImportBooks(rlistScan, syncScan, diskIndex);
    const targetPairs = args.verifySamples
      ? matches.matchedPairs.filter((match) =>
          VERIFY_SAMPLE_SPECS.some((spec) => match.disk.relPosix.includes(spec.matchSub))
        )
      : matches.matchedPairs;
    logImportPlan({ args, scans, matches, targetPairs });

    const context = { bridge, fileStore, domDoc: win.document, bookmarksMap };
    const conversion = await convertImportBooks({
      targetPairs,
      verifySamples: args.verifySamples,
      context,
      syncScan,
      diskIndex,
    });
    reportImport(args, scans, matches, conversion);
  } finally {
    await Promise.resolve(win.close?.()).catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[import-alreader] Fatal error:', err);
  process.exit(1);
});
