import type { IngestRequest } from '@/parsers/ingestService';
import type { IngestResult, ParseProgress } from '@/parsers/registry';
import { IndexedDBFallbackFileStore } from '@/storage/db';
import { OPFSFileStore } from '@/storage/opfsStore';

export type WorkerInboundMessage = {
  id: string;
  payload: Omit<IngestRequest, 'onProgress'>;
};

export type WorkerOutboundMessage =
  | { id: string; type: 'progress'; progress: ParseProgress }
  | { id: string; type: 'result'; result: IngestResult }
  | { id: string; type: 'error'; message: string };

const workerFileStore = new OPFSFileStore(new IndexedDBFallbackFileStore());

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const { id, payload } = event.data;
  try {
    const { ingestFromOpfs } = await import('@/parsers/ingestService');
    const result = await ingestFromOpfs(
      {
        ...payload,
        onProgress: (progress) => {
          const msg: WorkerOutboundMessage = { id, type: 'progress', progress };
          self.postMessage(msg);
        },
      },
      workerFileStore
    );
    const doneMsg: WorkerOutboundMessage = { id, type: 'result', result };
    self.postMessage(doneMsg);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errMsg: WorkerOutboundMessage = { id, type: 'error', message };
    self.postMessage(errMsg);
  }
};
