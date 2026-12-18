import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { isQuotaExceededError } from '@/storage/cacheManager';
import {
  deleteBookContentData,
  deleteChaptersFrom,
  getBookMetadata,
  getFolioDB,
  putBookMetadata,
} from '@/storage/db';
import { computeSampledContentHash } from '@/sync/bookIdentity';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { type IngestResult, type ParseProgress, parserRegistry } from './registry';
import { beginTextReplacement, preserveSource } from './import/textReplacement';
import { chooseEncoding } from './textEncodingChoice';

export interface IngestRequest {
  stageHash?: string;
  signal?: AbortSignal;
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex?: number;
  cachedWithoutReading?: boolean;
  archiveInnerPath?: string;
  encodingPort?: MessagePort;
  pdfPassword?: string;
  pdfPasswordPort?: MessagePort;
  encodingAction?: 'edit' | 'refresh';
  requireSavedTextEncoding?: boolean;
  onProgress?: (progress: ParseProgress) => void;
}

async function preserveExistingMetadataAndCleanChapters(
  metadata: BookMetadata,
  existing: BookMetadata | undefined,
  fileStore: LocalFileStore,
  source: Blob,
  replacement?: Awaited<ReturnType<typeof beginTextReplacement>>
): Promise<BookMetadata> {
  if (replacement) return replacement.publish(metadata, source);
  if (!existing) {
    return metadata;
  }

  if (existing.format === 'epub') {
    await deleteChaptersFrom(metadata.pathHash, 0);
  } else if (existing.chapterCount > metadata.chapterCount) {
    await deleteChaptersFrom(metadata.pathHash, metadata.chapterCount);
  }

  const merged = {
    ...preserveSource(metadata, existing),
    isPinned: existing.isPinned,
    addedAt: existing.addedAt,
    cachedWithoutReading: existing.cachedWithoutReading,
    ...(existing.cachedWithoutReading && { lastOpenedAt: existing.lastOpenedAt }),
  };
  await putBookMetadata(merged);
  if (existing.opfsKey && existing.opfsKey !== merged.opfsKey) {
    const db = await getFolioDB();
    if (!(await db.countFromIndex('books', 'by-opfsKey', existing.opfsKey))) {
      await fileStore.deleteFile(existing.opfsKey).catch(() => {});
    }
  }
  return merged;
}

export async function ingestFromOpfs(
  req: IngestRequest,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<IngestResult> {
  req.signal?.throwIfAborted();
  const progress = req.onProgress;
  req = {
    ...req,
    onProgress: (event) => {
      req.signal?.throwIfAborted();
      progress?.(event);
    },
  };
  let parsedPath = req.relativePath;
  let replacement: Awaited<ReturnType<typeof beginTextReplacement>> | undefined;
  let replacingText = false;
  try {
    const result = await ingest(
      req,
      fileStore,
      (path) => {
        parsedPath = path;
      },
      async (existing) => {
        if (
          req.encodingAction &&
          (!existing || existing.opfsKey !== req.opfsKey || existing.format !== 'txt')
        ) {
          throw new DOMException('Cached book changed', 'AbortError');
        }
        if (existing?.format === 'txt') {
          replacingText = true;
          replacement = await beginTextReplacement(req, fileStore, existing);
        }
        return replacement;
      }
    );
    if (!replacement) req.signal?.throwIfAborted();
    return result;
  } catch (error) {
    await replacement?.discard();
    if (req.stageHash || req.encodingAction || replacingText) throw error;
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    // The source has already been written. Never serve old metadata or partial chapters
    // against those bytes. Leave states, progressIndex and coverThumbnails alone.
    const pathHash = await computePathHash(parsedPath);
    await deleteBookContentData(pathHash);
    if (req.archiveEntryIndex === undefined && !req.archiveInnerPath) {
      const db = await getFolioDB();
      const owners = await db.getAllKeysFromIndex('books', 'by-opfsKey', req.opfsKey);
      await Promise.all(owners.map(deleteBookContentData));
      // A quota retry still needs the source; corrupt standalone payloads have no owner.
      if (!isQuotaExceededError(error)) await fileStore.deleteFile(req.opfsKey);
    }
    // A selected member can fail independently of other books in the same archive.
    throw error;
  }
}

function pdfPasswordRequester(
  req: IngestRequest
):
  | ((incorrect: boolean, fileName: string, pathHash: string) => Promise<string | null>)
  | undefined {
  const port = req.pdfPasswordPort;
  if (!port) return undefined;
  return (incorrect, fileName, pathHash) =>
    new Promise<string | null>((resolve) => {
      port.onmessage = (event) => resolve(typeof event.data === 'string' ? event.data : null);
      port.postMessage({ incorrect, fileName, pathHash });
    });
}

async function resolveDestination(req: IngestRequest, relativePath: string) {
  if (req.stageHash) return { pathHash: req.stageHash, existing: undefined };
  const pathHash = await computePathHash(relativePath);
  return { pathHash, existing: await getBookMetadata(pathHash) };
}

function destination(
  pathHash: string,
  relativePath: string,
  replacement?: { pathHash: string; relativePath: string }
) {
  return {
    pathHash: replacement?.pathHash ?? pathHash,
    relativePath: replacement?.relativePath ?? relativePath,
  };
}

async function ingest(
  req: IngestRequest,
  fileStore: LocalFileStore,
  selectPath: (path: string) => void,
  stageText: (
    existing?: BookMetadata
  ) => Promise<Awaited<ReturnType<typeof beginTextReplacement>> | undefined>
): Promise<IngestResult> {
  const requestPdfPassword = pdfPasswordRequester(req);
  const rawBlob = await fileStore.getFile(req.opfsKey);
  if (!rawBlob) {
    throw new Error(`Source file not found in local store: ${req.opfsKey}`);
  }

  const lower = req.fileName.toLowerCase();
  const isZip = lower.endsWith('.zip') || Boolean(req.archiveInnerPath);

  if (isZip) {
    const { inspectZipArchive, extractZipEntryBlob } = await import('./zipArchive');
    const codepage = req.zipCodepage ?? 'auto';
    req.onProgress?.({ stage: 'reading', percent: 5 });
    const entries = await inspectZipArchive(rawBlob, codepage);
    if (entries.length === 0) {
      throw new Error(`Archive "${req.fileName}" contains no supported books`);
    }

    const baseArchivePath = req.relativePath.includes('::')
      ? req.relativePath.slice(0, req.relativePath.indexOf('::'))
      : req.relativePath;

    if (entries.length > 1 && req.archiveEntryIndex === undefined && !req.archiveInnerPath) {
      return {
        kind: 'archive-directory',
        opfsKey: req.opfsKey,
        archivePath: baseArchivePath,
        archiveName: req.fileName,
        entries,
      };
    }

    const chosen =
      req.archiveEntryIndex !== undefined
        ? entries.find((e) => e.entryIndex === req.archiveEntryIndex)
        : req.archiveInnerPath
          ? (entries.find((e) => e.decodedPath === req.archiveInnerPath) ??
            (entries.length === 1 ? entries[0] : undefined))
          : entries[0];

    if (!chosen) {
      throw new Error(
        `Requested archive entry ${req.archiveInnerPath ?? req.archiveEntryIndex} not found`
      );
    }

    const virtualPath = `${baseArchivePath}::${chosen.decodedPath}`;
    selectPath(virtualPath);
    const { pathHash, existing } = await resolveDestination(req, virtualPath);
    const replacement = await stageText(existing);
    const parser = await parserRegistry.getOrLoadByFormat(chosen.format);
    if (!parser) {
      throw new Error(`No parser registered for format: ${chosen.format}`);
    }

    const extractedBlob = await extractZipEntryBlob(rawBlob, chosen.entryIndex);
    const isSingleBookArchive = entries.length === 1;
    let metadata = await parser.ingest({
      blob: extractedBlob,
      cachedWithoutReading: req.cachedWithoutReading,
      pdfPassword: req.pdfPassword,
      requestPdfPassword,
      ...(chosen.format === 'txt' &&
        (await chooseEncoding(req, extractedBlob, chosen.fileName, existing))),
      ...destination(pathHash, virtualPath, replacement),
      fileName: chosen.fileName,
      // Single-book archives display/match the outer archive container size (`file.size`), matching OS & cloud listings.
      fileSize: isSingleBookArchive ? rawBlob.size : extractedBlob.size,
      opfsKey: req.opfsKey,
      archiveInnerPath: chosen.decodedPath,
      zipCodepage: codepage,
      onProgress: req.onProgress,
    });
    if (!isSingleBookArchive && !metadata.contentHash) {
      metadata = { ...metadata, contentHash: await computeSampledContentHash(extractedBlob) };
      await putBookMetadata(metadata);
    }
    return {
      kind: 'book',
      metadata: await preserveExistingMetadataAndCleanChapters(
        metadata,
        existing,
        fileStore,
        extractedBlob,
        replacement
      ),
    };
  }

  const parser = await parserRegistry.findOrLoadForFileName(req.fileName);
  if (!parser) {
    throw new Error(`Unsupported book format: ${req.fileName}`);
  }

  const { pathHash, existing } = await resolveDestination(req, req.relativePath);
  const replacement = await stageText(existing);
  const metadata = await parser.ingest({
    blob: rawBlob,
    cachedWithoutReading: req.cachedWithoutReading,
    pdfPassword: req.pdfPassword,
    requestPdfPassword,
    ...(parser.format === 'txt' && (await chooseEncoding(req, rawBlob, req.fileName, existing))),
    ...destination(pathHash, req.relativePath, replacement),
    fileName: req.fileName,
    fileSize: rawBlob.size,
    opfsKey: req.opfsKey,
    zipCodepage: req.zipCodepage,
    onProgress: req.onProgress,
  });

  return {
    kind: 'book',
    metadata: await preserveExistingMetadataAndCleanChapters(
      metadata,
      existing,
      fileStore,
      rawBlob,
      replacement
    ),
  };
}
