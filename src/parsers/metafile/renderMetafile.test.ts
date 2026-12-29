import { afterEach, expect, it, vi } from 'vitest';
import { ParseJob } from '../core/abstractBookParser';
import { renderMetafile } from './renderMetafile';

function parseJob(signal?: AbortSignal) {
  return new ParseJob(
    {
      fileName: 'drawing.doc',
      pathHash: 'metafile-test',
      relativePath: 'drawing.doc',
      blob: new Blob(),
      fileSize: 0,
    },
    signal
  );
}

function stubWorker() {
  const worker = {
    onmessage: null as ((event: MessageEvent<Blob | undefined>) => void) | null,
    postMessage: vi.fn(),
    terminate: vi.fn(),
  };
  const construct = vi.fn(function Worker() {
    return worker;
  });
  vi.stubGlobal('Worker', construct);
  return { worker, construct };
}

const wmf = new Blob(['drawing'], { type: 'image/wmf' });
const svg = new Blob(['<svg/>'], { type: 'image/svg+xml' });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('opens a single module worker lazily and serializes requests until job cleanup', async () => {
  const { worker, construct } = stubWorker();
  const job = parseJob();
  expect(await renderMetafile(job, new Blob(['png'], { type: 'image/png' }))).toBeUndefined();
  expect(construct).not.toHaveBeenCalled();

  const first = renderMetafile(job, wmf);
  const second = renderMetafile(job, wmf);
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
  expect(construct).toHaveBeenCalledWith(
    expect.objectContaining({ pathname: expect.stringContaining('metafile.worker.ts') }),
    { type: 'module' }
  );
  worker.onmessage?.(new MessageEvent('message', { data: undefined }));
  expect(await first).toBeUndefined();
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(2));
  worker.onmessage?.(new MessageEvent('message', { data: svg }));
  expect(await second).toBe(svg);
  await job.dispose(false);
  expect(construct).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('settles active and queued requests when the job aborts', async () => {
  const { worker } = stubWorker();
  const controller = new AbortController();
  const job = parseJob(controller.signal);
  const renders = [renderMetafile(job, wmf), renderMetafile(job, wmf)];
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
  controller.abort();
  expect(await Promise.all(renders)).toEqual([undefined, undefined]);
  await job.dispose(true);
  expect(worker.postMessage).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('times out a hung worker and skips remaining images in the job', async () => {
  vi.useFakeTimers();
  const { worker } = stubWorker();
  const job = parseJob();
  const pending = renderMetafile(job, wmf);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await pending).toBeUndefined();
  expect(await renderMetafile(job, wmf)).toBeUndefined();
  expect(worker.postMessage).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
  await job.dispose(false);
});

it('bounds input per image and across a job', async () => {
  const { worker, construct } = stubWorker();
  const job = parseJob();
  const largest = new Blob([new Uint8Array(4 * 1024 * 1024)], { type: 'image/wmf' });
  const oversized = new Blob([largest, 'x'], { type: 'image/wmf' });
  const read = vi.fn(async () => wmf);
  expect(await renderMetafile(job, oversized)).toBeUndefined();
  expect(construct).not.toHaveBeenCalled();
  worker.postMessage.mockImplementation(() => {
    worker.onmessage?.(new MessageEvent('message', { data: svg }));
  });
  for (let index = 0; index < 4; index++) expect(await renderMetafile(job, largest)).toBe(svg);
  expect(await renderMetafile(job, { size: wmf.size, type: wmf.type, read })).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  expect(worker.postMessage).toHaveBeenCalledTimes(4);
  await job.dispose(false);
});

it('rejects a deferred image larger than advertised and keeps the job usable', async () => {
  const { worker, construct } = stubWorker();
  const job = parseJob();
  const read = vi.fn(async () => wmf);
  expect(await renderMetafile(job, { size: 1, type: wmf.type, read })).toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
  expect(construct).not.toHaveBeenCalled();
  worker.postMessage.mockImplementation(() => {
    worker.onmessage?.(new MessageEvent('message', { data: svg }));
  });
  expect(await renderMetafile(job, { size: wmf.size, type: wmf.type, read })).toBe(svg);
  await job.dispose(false);
});

it('skips images when workers are unavailable', async () => {
  vi.stubGlobal('Worker', undefined);
  const job = parseJob();
  expect(await renderMetafile(job, wmf)).toBeUndefined();
  await job.dispose(false);
});
