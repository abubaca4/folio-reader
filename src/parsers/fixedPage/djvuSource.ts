import type { DjvuBitmap, DjvuOutlineResult, DjvuPageInfo, DjvuText } from '@/workers/djvuProtocol';
import { DjvuWorkerClient } from './djvuWorkerClient';
export interface DjvuPage {
  width: number;
  height: number;
  render(canvas: HTMLCanvasElement): Promise<void>;
  getText(): Promise<DjvuText | undefined>;
  cleanup(): void;
}

export interface DjvuDocument {
  numPages: number;
  getPage(oneBased: number): Promise<DjvuPage>;
  readOutline(signal?: AbortSignal): Promise<DjvuOutlineResult>;
  destroy(): void;
}

export async function openDjvu(blob: Blob, signal?: AbortSignal): Promise<DjvuDocument> {
  const client = new DjvuWorkerClient();
  try {
    const numPages = await client.request<number>({ type: 'open', blob }, signal);
    return {
      numPages,
      async getPage(oneBased) {
        if (!Number.isInteger(oneBased) || oneBased < 1 || oneBased > numPages) {
          throw new RangeError('DjVu page is out of range');
        }
        const index = oneBased - 1;
        const info = await client.request<DjvuPageInfo>({ type: 'page', index });
        const controller = new AbortController();
        return {
          width: info.width,
          height: info.height,
          async render(canvas) {
            const bitmap = await client.request<DjvuBitmap>(
              {
                type: 'render',
                index,
                info,
                width: canvas.width,
                height: canvas.height,
              },
              controller.signal
            );
            controller.signal.throwIfAborted();
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const context = canvas.getContext('2d');
            if (!context) throw new Error('Cannot draw DjVu page');
            const pixels = new Uint8ClampedArray(bitmap.pixels);
            context.putImageData(new ImageData(pixels, bitmap.width, bitmap.height), 0, 0);
          },
          getText: () =>
            client.request<DjvuText | undefined>({ type: 'text', index }, controller.signal),
          cleanup: () => controller.abort(),
        };
      },
      readOutline: (signal) =>
        client.request<DjvuOutlineResult>({ type: 'outline', blob, numPages }, signal),
      destroy: () => client.destroy(),
    };
  } catch (error) {
    client.destroy();
    throw error;
  }
}
