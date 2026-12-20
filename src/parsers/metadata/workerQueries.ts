import type { ZipCodepage } from '@/types/book';
import { dispatch, getParserWorker } from '@/workers/parserTransport';
import { serveHeaderPages, type HeaderPageReader } from './catalogHeaderPort';
import type { HeaderInfo } from './catalogMetadata';

export function runWorkerCover(file: File, zipCodepage: ZipCodepage = 'auto') {
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'cover', { file, fileName: file.name, zipCodepage });
  return import('./coverExtraction').then(({ extractCoverBlob }) =>
    extractCoverBlob(file, file.name, zipCodepage)
  );
}

export async function runWorkerCatalogHeader(info: HeaderInfo, source: Blob | HeaderPageReader) {
  const worker = getParserWorker();
  if (!worker) {
    const { parseCatalogHeader } = await import('./catalogHeader');
    return parseCatalogHeader(info, source);
  }
  if (typeof source !== 'function') return dispatch(worker, 'catalog', { info, blob: source });
  const { port1, port2 } = new MessageChannel();
  let providerError: unknown;
  serveHeaderPages(port1, source, (error) => {
    providerError = error;
  });
  try {
    return await dispatch(worker, 'catalog', { info, port: port2 }, { transfer: [port2] });
  } catch (error) {
    throw providerError ?? error;
  } finally {
    port1.close();
    port2.close();
  }
}
