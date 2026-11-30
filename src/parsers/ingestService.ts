import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import type { ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { ensureDefaultParsersRegistered, parserRegistry } from './index';
import type { IngestResult, ParseProgress } from './registry';
import { extractZipEntryBlob, inspectZipArchive } from './zipArchive';

export interface IngestRequest {
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex?: number;
  onProgress?: (progress: ParseProgress) => void;
}

export async function ingestFromOpfs(
  req: IngestRequest,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<IngestResult> {
  ensureDefaultParsersRegistered();

  const rawBlob = await fileStore.getFile(req.opfsKey);
  if (!rawBlob) {
    throw new Error(`Source file not found in local store: ${req.opfsKey}`);
  }

  const lower = req.fileName.toLowerCase();
  const isZip = lower.endsWith('.zip');

  if (isZip) {
    const codepage = req.zipCodepage ?? 'auto';
    req.onProgress?.({ stage: 'reading', percent: 5 });
    const entries = await inspectZipArchive(rawBlob, codepage);
    if (entries.length === 0) {
      throw new Error(`Archive "${req.fileName}" contains no supported FB2 or EPUB books`);
    }

    if (entries.length > 1 && req.archiveEntryIndex === undefined) {
      return {
        kind: 'archive-directory',
        opfsKey: req.opfsKey,
        archivePath: req.relativePath,
        archiveName: req.fileName,
        entries,
      };
    }

    const chosen =
      req.archiveEntryIndex !== undefined
        ? entries.find((e) => e.entryIndex === req.archiveEntryIndex)
        : entries[0];

    if (!chosen) {
      throw new Error(`Requested archive entry index ${req.archiveEntryIndex} not found`);
    }

    const virtualPath = `${req.relativePath}::${chosen.decodedPath}`;
    const pathHash = await computePathHash(virtualPath);
    const parser = parserRegistry.getByFormat(chosen.format);
    if (!parser) {
      throw new Error(`No parser registered for format: ${chosen.format}`);
    }

    const extractedBlob = await extractZipEntryBlob(rawBlob, chosen.entryIndex);
    const metadata = await parser.ingest({
      blob: extractedBlob,
      pathHash,
      relativePath: virtualPath,
      fileName: chosen.fileName,
      fileSize: extractedBlob.size,
      opfsKey: req.opfsKey,
      archiveInnerPath: chosen.decodedPath,
      zipCodepage: codepage,
      onProgress: req.onProgress,
    });
    return { kind: 'book', metadata };
  }

  const parser = parserRegistry.findForFileName(req.fileName);
  if (!parser) {
    throw new Error(`Unsupported book format: ${req.fileName}`);
  }

  const pathHash = await computePathHash(req.relativePath);
  const metadata = await parser.ingest({
    blob: rawBlob,
    pathHash,
    relativePath: req.relativePath,
    fileName: req.fileName,
    fileSize: rawBlob.size,
    opfsKey: req.opfsKey,
    zipCodepage: req.zipCodepage,
    onProgress: req.onProgress,
  });

  return { kind: 'book', metadata };
}
