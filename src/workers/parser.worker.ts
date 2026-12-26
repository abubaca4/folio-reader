import { UnsupportedFormatError } from '@/parsers/import/unsupportedFormatError';
import { headerPagesFromPort } from '@/parsers/metadata/catalogHeaderPort';
import { IndexedDBFallbackFileStore } from '@/storage/db';
import { OPFSFileStore } from '@/storage/opfsStore';
import type { WorkerInboundMessage, WorkerOutboundMessage } from './parserProtocol';

const workerFileStore = new OPFSFileStore(new IndexedDBFallbackFileStore());
const controllers = new Map<string, AbortController>();
const send = (msg: WorkerOutboundMessage) => self.postMessage(msg);

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const job = event.data;
  const { id } = job;
  try {
    switch (job.type) {
      case 'translateAnchors': {
        const { translateSyncedAnchors } = await import('@/parsers/txt/textEncodingAnchors');
        const { book, state } = job.payload;
        send({
          id,
          type: 'result',
          result: await translateSyncedAnchors(book, state, workerFileStore),
        });
        return;
      }
      case 'cancel-ingest':
      case 'cancel-search':
        controllers.get(id)?.abort();
        return;
      case 'cover': {
        const { extractCoverBlob } = await import('@/parsers/metadata/coverExtraction');
        const { file, fileName, zipCodepage } = job.payload;
        send({ id, type: 'result', result: await extractCoverBlob(file, fileName, zipCodepage) });
        return;
      }
      case 'catalog': {
        const payload = job.payload;
        try {
          const { parseCatalogHeader } = await import('@/parsers/metadata/catalogHeader');
          const source = 'port' in payload ? headerPagesFromPort(payload.port) : payload.blob;
          send({ id, type: 'result', result: await parseCatalogHeader(payload.info, source) });
        } finally {
          if ('port' in payload) payload.port.close();
        }
        return;
      }
      case 'chapter': {
        const { readEpubChapter } = await import('@/parsers/epub/chapter');
        const result = await readEpubChapter(job.payload, workerFileStore);
        send({ id, type: 'result', result });
        return;
      }
      case 'search': {
        const controller = new AbortController();
        controllers.set(id, controller);
        try {
          const { scanBook } = await import('@/reader/bookSearchScan');
          const result = await scanBook(
            {
              ...job.payload,
              signal: controller.signal,
              onProgress: (done, total) => send({ id, type: 'search-progress', done, total }),
            },
            workerFileStore
          );
          send({ id, type: 'result', result });
        } finally {
          controllers.delete(id);
        }
        return;
      }
      case 'ingest': {
        const controller = new AbortController();
        controllers.set(id, controller);
        try {
          const { ingestFromOpfs } = await import('@/parsers/import/ingest');
          const result = await ingestFromOpfs(
            {
              ...job.payload,
              signal: controller.signal,
              onProgress: (progress) => send({ id, type: 'progress', progress }),
            },
            workerFileStore
          );
          send({ id, type: 'result', result });
        } finally {
          controllers.delete(id);
        }
      }
    }
  } catch (err) {
    reportFailure(id, err);
  }
};

function reportFailure(id: string, error: unknown) {
  const known = error instanceof Error || error instanceof DOMException;
  send({
    id,
    type: 'error',
    name: known ? error.name : undefined,
    message: known ? error.message : String(error),
    unsupportedFormat: error instanceof UnsupportedFormatError ? error.format : undefined,
  });
}
