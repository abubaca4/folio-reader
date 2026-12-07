import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { isQuotaExceededError } from '@/storage/cacheManager';
import { deleteBookContentData, deleteChaptersFrom, getBookMetadata, getFolioDB, putBookMetadata } from '@/storage/db';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { type IngestResult, type ParseProgress, parserRegistry } from './registry';

export interface IngestRequest {
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex?: number;
  archiveInnerPath?: string;
  onProgress?: (progress: ParseProgress) => void;
}

async function preserveExistingMetadataAndCleanChapters(
  metadata: BookMetadata,
  existing: BookMetadata | undefined
): Promise<BookMetadata> {
  if (!existing) {
    return metadata;
  }

  if (existing.format === 'epub') {
    await deleteChaptersFrom(metadata.pathHash, 0);
  } else if (existing.chapterCount > metadata.chapterCount) {
    await deleteChaptersFrom(metadata.pathHash, metadata.chapterCount);
  }

  const merged: BookMetadata = {
    ...metadata,
    isPinned: existing.isPinned,
    addedAt: existing.addedAt,
    sourceId: existing.sourceId,
    sourceUri: existing.sourceUri,
    contentHash: existing.contentHash,
    providerHash: existing.providerHash,
    syncBookId: existing.syncBookId,
    remoteEtag: existing.remoteEtag,
    remoteRev: existing.remoteRev,
    remoteSize: existing.remoteSize,
    remoteMtime: existing.remoteMtime,
    remoteLastModified: existing.remoteLastModified,
  };
  await putBookMetadata(merged);
  return merged;
}

export async function ingestFromOpfs(
  req: IngestRequest,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<IngestResult> {
  let parsedPath = req.relativePath;
  try {
    return await ingest(req, fileStore, (path) => { parsedPath = path; });
  } catch (error) {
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

async function ingest(req: IngestRequest, fileStore: LocalFileStore, selectPath: (path: string) => void): Promise<IngestResult> {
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
      throw new Error(`Archive "${req.fileName}" contains no supported FB2 or EPUB books`);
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
        const pathHash = await computePathHash(virtualPath);
    const existing = await getBookMetadata(pathHash);
    const parser = await parserRegistry.getOrLoadByFormat(chosen.format);
    if (!parser) {
      throw new Error(`No parser registered for format: ${chosen.format}`);
    }

    const extractedBlob = await extractZipEntryBlob(rawBlob, chosen.entryIndex);
    const isSingleBookArchive = entries.length === 1;
    const metadata = await parser.ingest({
      blob: extractedBlob,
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
    return {
      kind: 'book',
      metadata: await preserveExistingMetadataAndCleanChapters(metadata, existing),
    };
  }

  const parser = await parserRegistry.findOrLoadForFileName(req.fileName);
  if (!parser) {
    throw new Error(`Unsupported book format: ${req.fileName}`);
  }

  const pathHash = await computePathHash(req.relativePath);
  const existing = await getBookMetadata(pathHash);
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

  return {
    kind: 'book',
    metadata: await preserveExistingMetadataAndCleanChapters(metadata, existing),
  };
}
