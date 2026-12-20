import type { ZipBookEntry } from '../archive/zipArchive';
import type { IngestRequest } from './ingestRequest';

export async function resolveSource(req: IngestRequest, rawBlob: Blob) {
  const lower = req.fileName.toLowerCase();
  const isZip = lower.endsWith('.zip') || Boolean(req.archiveInnerPath);

  if (isZip) {
    const { inspectZipArchive, extractZipEntryBlob } = await import('../archive/zipArchive');
    const codepage = req.zipCodepage ?? 'auto';
    req.onProgress?.({ stage: 'reading', percent: 5 });
    const entries = await inspectZipArchive(rawBlob, codepage);
    if (entries.length === 0) {
      throw new Error(`Archive "${req.fileName}" contains no supported books`);
    }

    const baseArchivePath = req.relativePath.split('::')[0]!;

    if (entries.length > 1 && req.archiveEntryIndex === undefined && !req.archiveInnerPath) {
      return {
        kind: 'archive-directory' as const,
        opfsKey: req.opfsKey,
        archivePath: baseArchivePath,
        archiveName: req.fileName,
        entries,
      };
    }

    const chosen = selectMember(req, entries);
    if (!chosen) {
      throw new Error(
        `Requested archive entry ${req.archiveInnerPath ?? req.archiveEntryIndex} not found`
      );
    }

    const blob = await extractZipEntryBlob(rawBlob, chosen.entryIndex);
    const virtualPath = `${baseArchivePath}::${chosen.decodedPath}`;

    return {
      kind: 'source' as const,
      relativePath: virtualPath,
      fileName: chosen.fileName,
      fileSize: entries.length === 1 ? rawBlob.size : blob.size,
      archiveInnerPath: chosen.decodedPath,
      multiple: entries.length > 1,
      blob,
    };
  }
  return {
    kind: 'source' as const,
    relativePath: req.relativePath,
    fileName: req.fileName,
    fileSize: rawBlob.size,
    archiveInnerPath: undefined,
    multiple: false,
    blob: rawBlob,
  };
}

function selectMember(req: IngestRequest, entries: ZipBookEntry[]) {
  return req.archiveEntryIndex !== undefined
    ? entries.find((e) => e.entryIndex === req.archiveEntryIndex)
    : req.archiveInnerPath
      ? (entries.find((e) => e.decodedPath === req.archiveInnerPath) ??
        (req.stageHash && !req.requireExactArchiveMember && entries.length === 1
          ? entries[0]
          : undefined))
      : entries[0];
}
