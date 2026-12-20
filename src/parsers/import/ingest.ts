import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { getBookMetadata, putBookMetadata } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import { computeSampledContentHash } from '@/sync/bookIdentity';
import type { BookMetadata } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import type { BookFormatParser, IngestResult, ParseContext } from '../core/contracts';
import { parserRegistry } from '../registry';
import { chooseEncoding } from '../txt/textEncodingChoice';
import { beginLocalReplacement } from './localReplacement';
import type { IngestRequest } from './ingestRequest';
import { resolveSource } from './resolveSource';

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
  parser: BookFormatParser,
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

  const metadata = await parser.parse(context, req.signal);
  if (source.multiple && !metadata.contentHash) {
    metadata.contentHash = await computeSampledContentHash(blob);
  }
  req.signal?.throwIfAborted();
  if (req.stageHash !== undefined) {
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
