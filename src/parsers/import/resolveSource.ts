import type { ZipBookEntry } from '../archive/zipArchive';
import type { IngestRequest } from './ingestRequest';
import { UnsupportedFormatError } from './unsupportedFormatError';

async function checkSignature(req: IngestRequest, blob: Blob, fileName: string) {
  const { detectUnsupportedFormat } = await import('../signatures');
  const format = await detectUnsupportedFormat(blob, fileName, {
    allowTextDocuments: !/\.(?:txt|md|markdown)$/i.test(fileName),
  });
  req.signal?.throwIfAborted();
  if (format) throw new UnsupportedFormatError(format);
}

export async function resolveSource(req: IngestRequest, rawBlob: Blob) {
  const lower = req.fileName.toLowerCase();
  const isZip = lower.endsWith('.zip') || Boolean(req.archiveInnerPath);

  if (isZip) {
    const { inspectZipArchive, extractZipEntryBlob } = await import('../archive/zipArchive');
    const codepage = req.zipCodepage ?? 'auto';
    req.onProgress?.({ stage: 'reading', percent: 5 });
    const checkOuterSignature = () => {
      if (hasExplicitMember(req)) return;
      return checkSignature(req, rawBlob, req.fileName);
    };
    const entries = await inspectZipArchive(rawBlob, codepage).catch(async (error: unknown) => {
      await checkOuterSignature();
      throw error;
    });
    if (entries.length === 0) {
      await checkOuterSignature();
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
    await checkSignature(req, blob, chosen.fileName);
    const virtualPath = `${baseArchivePath}::${chosen.decodedPath}`;

    return {
      kind: 'source' as const,
      relativePath: virtualPath,
      fileName: chosen.fileName,
      fileSize: entries.length === 1 ? rawBlob.size : blob.size,
      archiveInnerPath: chosen.decodedPath,
      archiveDisplayPath: chosen.displayPath,
      multiple: entries.length > 1,
      blob,
    };
  }
  await checkSignature(req, rawBlob, req.fileName);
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

function hasExplicitMember(req: IngestRequest) {
  return (
    req.archiveEntryIndex !== undefined ||
    req.requireExactArchiveMember ||
    Boolean(req.archiveInnerPath && !req.stageHash)
  );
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
