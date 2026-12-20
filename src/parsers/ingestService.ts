import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { getBookMetadata, putBookMetadata } from '@/storage/db';
import { isSameCachedEdition, type EditionIdentity } from '@/storage/replacement/commit';
import { computeSampledContentHash } from '@/sync/bookIdentity';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import {
  type IngestResult,
  type ParseContext,
  type ParseProgress,
  parserRegistry,
} from './registry';
import { beginLocalReplacement } from './import/localReplacement';
import { chooseEncoding } from './txt/textEncodingChoice';

export interface IngestRequest {
  expectedEdition?: EditionIdentity;
  stageHash?: string;
  signal?: AbortSignal;
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex?: number;
  cachedWithoutReading?: boolean;
  archiveInnerPath?: string;
  requireExactArchiveMember?: boolean;
  encodingPort?: MessagePort;
  pdfPassword?: string;
  pdfPasswordPort?: MessagePort;
  encodingAction?: 'edit' | 'refresh';
  requireSavedTextEncoding?: boolean;
  onProgress?: (progress: ParseProgress) => void;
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

async function resolveSource(req: IngestRequest, rawBlob: Blob) {
  const lower = req.fileName.toLowerCase();
  const isZip = lower.endsWith('.zip') || Boolean(req.archiveInnerPath);

  if (isZip) {
    const { inspectZipArchive, extractZipEntryBlob } = await import('./archive/zipArchive');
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

function checkTarget(req: IngestRequest, existing?: BookMetadata) {
  const expected = req.expectedEdition;
  if (expected && !isSameCachedEdition(expected, existing))
    throw new DOMException('Edition changed', 'AbortError');
  if (
    req.encodingAction &&
    (!existing || existing.opfsKey !== req.opfsKey || existing.format !== 'txt')
  )
    throw new DOMException('Cached book changed', 'AbortError');
}

function ingestPathHash(req: IngestRequest, relativePath: string) {
  return req.stageHash ?? req.expectedEdition?.pathHash ?? computePathHash(relativePath);
}

export async function ingestFromOpfs(
  req: IngestRequest,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<IngestResult> {
  req.signal?.throwIfAborted();
  const raw = await fileStore.getFile(req.opfsKey);
  if (!raw) throw Error('Source file not found in local store: ' + req.opfsKey);
  const source = await resolveSource(req, raw);
  if (source.kind === 'archive-directory') return source;
  const { relativePath, fileName, blob } = source;
  const pathHash = await ingestPathHash(req, relativePath);
  const existing = req.stageHash ? undefined : await getBookMetadata(pathHash);
  checkTarget(req, existing);
  const parser = await parserRegistry.findOrLoadForFileName(fileName);
  if (!parser) throw Error('Unsupported book format: ' + fileName);
  const replacement = req.stageHash
    ? undefined
    : await beginLocalReplacement(req, fileStore, existing, {
        pathHash,
        relativePath,
        format: parser.format,
      });
  try {
    const metadata = await parseSource(
      req,
      source,
      parser,
      existing,
      replacement ?? { pathHash, relativePath }
    );
    req.signal?.throwIfAborted();
    if (!replacement) return { kind: 'book', metadata };
    const published = await replacement.publish(metadata, blob);
    notifyPublished(req);
    return { kind: 'book', metadata: published };
  } catch (error) {
    await replacement?.discard();
    throw error;
  }
}

async function parseSource(
  req: IngestRequest,
  source: Extract<Awaited<ReturnType<typeof resolveSource>>, { kind: 'source' }>,
  parser: import('./core/contracts').BookFormatParser,
  existing: BookMetadata | undefined,
  destination: Pick<BookMetadata, 'pathHash' | 'relativePath'>
) {
  const { blob, fileName } = source;
  const context: ParseContext = {
    ...source,
    pathHash: destination.pathHash,
    relativePath: destination.relativePath,
    opfsKey: req.opfsKey,
    zipCodepage: source.archiveInnerPath ? (req.zipCodepage ?? 'auto') : req.zipCodepage,
    cachedWithoutReading: req.cachedWithoutReading,
    pdfPassword: req.pdfPassword,
    requestPdfPassword: pdfPasswordRequester(req),
    ...(parser.format === 'txt' && (await chooseEncoding(req, blob, fileName, existing))),
    onProgress(event) {
      req.signal?.throwIfAborted();
      if (event.percent < 100) req.onProgress?.(event);
    },
  };

  const metadata = await (parser.parse
    ? parser.parse(context, req.signal)
    : parser.ingest(context));
  const needsHash = source.multiple && !metadata.contentHash;
  if (needsHash) {
    metadata.contentHash = await computeSampledContentHash(blob);
  }
  req.signal?.throwIfAborted();
  if (parser.parse ? req.stageHash !== undefined : needsHash) {
    await putBookMetadata(metadata);
  }
  return metadata;
}
function notifyPublished(req: IngestRequest) {
  try {
    req.onProgress?.({ stage: 'saving', percent: 100 });
  } catch {
    /* already committed */
  }
}

function selectMember(req: IngestRequest, entries: import('./archive/zipArchive').ZipBookEntry[]) {
  return req.archiveEntryIndex !== undefined
    ? entries.find((e) => e.entryIndex === req.archiveEntryIndex)
    : req.archiveInnerPath
      ? (entries.find((e) => e.decodedPath === req.archiveInnerPath) ??
        (req.stageHash && !req.requireExactArchiveMember && entries.length === 1
          ? entries[0]
          : undefined))
      : entries[0];
}
