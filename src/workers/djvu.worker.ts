import { DjvuSource } from './djvuCore';
import type { DjvuRequest, DjvuResponse, DjvuWorkerData } from './djvuProtocol';

const worker = self as unknown as DedicatedWorkerGlobalScope;
let source: DjvuSource | undefined;
let queue = Promise.resolve();
const pending = new Set<number>();

function respond(response: DjvuResponse, transfer: Transferable[] = []) {
  worker.postMessage(response, transfer);
}

worker.onmessage = ({ data }: MessageEvent<DjvuRequest>) => {
  if (data.type === 'cancel') {
    pending.delete(data.requestId);
    return;
  }
  pending.add(data.id);
  queue = queue.then(async () => {
    if (!pending.has(data.id)) return;
    try {
      let result: DjvuWorkerData;
      if (data.type === 'open') {
        source = await DjvuSource.open(data.blob);
        result = source.numPages;
      } else if (data.type === 'outline') {
        const { readDjvuOutline } = await import('./djvuOutline');
        result = await readDjvuOutline(data.blob, data.numPages).catch(() => []);
      } else {
        if (!source) throw new Error('DjVu document is closed');
        switch (data.type) {
          case 'page':
            result = await source.getPage(data.index);
            break;
          case 'render':
            result = await source.render(data.index, data.info, data.width, data.height);
            break;
          case 'text':
            result = await source.getText(data.index);
            break;
        }
      }
      if (pending.delete(data.id)) {
        const transfer =
          result && typeof result === 'object' && 'pixels' in result ? [result.pixels] : [];
        respond({ id: data.id, result }, transfer);
      }
    } catch (error) {
      if (pending.delete(data.id)) {
        respond({ id: data.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
  });
};
