import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { isQuotaExceededError } from '@/storage/cacheManager';
import {
  deleteBookContentData,
  deleteChaptersFrom,
  getBookMetadata,
  getBookState,
  getFolioDB,
  putBookMetadata,
} from '@/storage/db';
import { computeSampledContentHash } from '@/sync/bookIdentity';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { type IngestResult, type ParseProgress, parserRegistry } from './registry';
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
  stagedTextKey?: string
): Promise<BookMetadata> {
  if (!existing) {
    return metadata;
  }

  if (existing.format === 'epub') {
    await deleteChaptersFrom(metadata.pathHash, 0);
  } else if (!stagedTextKey && existing.chapterCount > metadata.chapterCount) {
    await deleteChaptersFrom(metadata.pathHash, metadata.chapterCount);
  }

  const merged: BookMetadata = {
    ...metadata,
    isPinned: existing.isPinned,
    addedAt: existing.addedAt,
    cachedWithoutReading: existing.cachedWithoutReading,
    ...(existing.cachedWithoutReading && { lastOpenedAt: existing.lastOpenedAt }),
    sourceId: existing.sourceId,
    sourceUri: existing.sourceUri,
    contentHash: metadata.contentHash ?? existing.contentHash,
    providerHash: existing.providerHash,
    syncBookId: existing.syncBookId,
    remoteEtag: existing.remoteEtag,
    remoteRev: existing.remoteRev,
    remoteSize: existing.remoteSize,
    remoteMtime: existing.remoteMtime,
    remoteLastModified: existing.remoteLastModified,
  };
  if (stagedTextKey) {
    const sameSource =
      existing.opfsKey === metadata.opfsKey ||
      (existing.contentHash === metadata.contentHash &&
        existing.textEncodingFingerprint === metadata.textEncodingFingerprint);
    const changingDecoder = sameSource && existing.textEncoding !== merged.textEncoding;
    const state = changingDecoder ? await getBookState(merged.pathHash) : undefined;
    const originalState = JSON.stringify(state);
    const remapped =
      state &&
      (await (
        await import('./textEncodingAnchors')
      ).remapTextAnchors(source, existing, merged, state));
    const db = await getFolioDB();
    const tx = db.transaction(['chapters', 'books', 'states'], 'readwrite');
    const current = await tx.objectStore('books').get(merged.pathHash);
    if (
      !current ||
      current.opfsKey !== existing.opfsKey ||
      current.textEncodingUpdatedAt !== existing.textEncodingUpdatedAt
    ) {
      await tx.done;
      throw new DOMException('Cached book changed', 'AbortError');
    }
    if (
      changingDecoder &&
      JSON.stringify(await tx.objectStore('states').get(merged.pathHash)) !== originalState
    ) {
      await tx.done;
      throw new Error('Reading position changed during encoding conversion');
    }
    if (remapped) await tx.objectStore('states').put(remapped);
    merged.isPinned = current.isPinned;
    merged.lastOpenedAt = current.lastOpenedAt;
    merged.cachedWithoutReading = current.cachedWithoutReading;
    const chapters = tx.objectStore('chapters');
    await chapters.delete(IDBKeyRange.bound([merged.pathHash, 0], [merged.pathHash, Infinity]));
    let cursor = await chapters.index('by-pathHash').openCursor(stagedTextKey);
    while (cursor) {
      await chapters.put({ ...cursor.value, pathHash: merged.pathHash });
      await cursor.delete();
      cursor = await cursor.continue();
    }
    await tx.objectStore('books').put(merged);
    await tx.done;
  } else {
    await putBookMetadata(merged);
  }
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
  let stagedTextKey: string | undefined;
  try {
    const result = await ingest(
      req,
      fileStore,
      (path) => {
        parsedPath = path;
      },
      (existing) => {
        if (
          req.encodingAction &&
          (!existing || existing.opfsKey !== req.opfsKey || existing.format !== 'txt')
        ) {
          throw new DOMException('Cached book changed', 'AbortError');
        }
        if (
          existing?.format === 'txt' &&
          (req.encodingAction || existing.opfsKey !== req.opfsKey)
        ) {
          stagedTextKey = `staged:${existing.pathHash}:${crypto.randomUUID()}`;
        }
        return stagedTextKey;
      }
    );
    req.signal?.throwIfAborted();
    return result;
  } catch (error) {
    if (req.stageHash) throw error;
    if (req.encodingAction) {
      if (stagedTextKey) await deleteChaptersFrom(stagedTextKey, 0);
      throw error;
    }
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    // The source has already been written. Never serve old metadata or partial chapters
    // against those bytes. Leave states, progressIndex and coverThumbnails alone.
    const pathHash = await computePathHash(parsedPath);
    if (stagedTextKey) await deleteChaptersFrom(stagedTextKey, 0);
    else await deleteBookContentData(pathHash);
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

async function ingest(
  req: IngestRequest,
  fileStore: LocalFileStore,
  selectPath: (path: string) => void,
  stageText: (existing?: BookMetadata) => string | undefined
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
    const stagedTextKey = stageText(existing);
    const parser = await parserRegistry.getOrLoadByFormat(chosen.format);
    if (!parser) {
      throw new Error(`No parser registered for format: ${chosen.format}`);
    }

    const extractedBlob = await extractZipEntryBlob(rawBlob, chosen.entryIndex);
    const isSingleBookArchive = entries.length === 1;
    let metadata = await parser.ingest({
      blob: extractedBlob,
      cachedWithoutReading: req.cachedWithoutReading,
      stagedTextKey,
      pdfPassword: req.pdfPassword,
      requestPdfPassword,
      ...(chosen.format === 'txt' &&
        (await chooseEncoding(req, extractedBlob, chosen.fileName, existing))),
      pathHash,
      relativePath: virtualPath,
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
        stagedTextKey
      ),
    };
  }

  const parser = await parserRegistry.findOrLoadForFileName(req.fileName);
  if (!parser) {
    throw new Error(`Unsupported book format: ${req.fileName}`);
  }

  const { pathHash, existing } = await resolveDestination(req, req.relativePath);
  const stagedTextKey = stageText(existing);
  const metadata = await parser.ingest({
    blob: rawBlob,
    cachedWithoutReading: req.cachedWithoutReading,
    stagedTextKey,
    pdfPassword: req.pdfPassword,
    requestPdfPassword,
    ...(parser.format === 'txt' && (await chooseEncoding(req, rawBlob, req.fileName, existing))),
    pathHash,
    relativePath: req.relativePath,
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
      stagedTextKey
    ),
  };
}
