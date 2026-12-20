import { usesDedicatedWorker } from '../core/formats';
import type { ParseProgress } from '../core/contracts';
import { recallPdfPassword } from '../pdfPassword';
import { computePathHash } from '@/utils/pathHash';
import { dispatch, getParserWorker } from '@/workers/parserTransport';
import type { ParserJobs } from '@/workers/parserProtocol';
import { openIngestPrompts } from './ingestPrompts';

export async function runIngest(
  payload: ParserJobs['ingest']['payload'],
  onProgress?: (progress: ParseProgress) => void,
  interactive = false,
  signal?: AbortSignal
) {
  // Fixed-page formats already use separate decoder workers.
  const worker = usesDedicatedWorker(payload.fileName) ? null : getParserWorker();
  if (payload.pdfPassword === undefined && /\.pdf$/i.test(payload.fileName)) {
    payload.pdfPassword = recallPdfPassword(await computePathHash(payload.relativePath));
  }
  const prompts = await openIngestPrompts(payload, interactive, signal);
  try {
    if (worker) {
      return await dispatch(worker, 'ingest', payload, {
        onProgress,
        transfer: prompts.transfer,
        signal,
      });
    }
    const { ingestFromOpfs } = await import('./ingest');
    return await ingestFromOpfs({ ...payload, onProgress, signal });
  } catch (error) {
    throw prompts.error() ?? error;
  } finally {
    prompts.close();
  }
}
