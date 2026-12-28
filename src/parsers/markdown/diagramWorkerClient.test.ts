import { afterEach, expect, it, vi } from 'vitest';
import { DiagramWorkerClient } from './diagramWorkerClient';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function openWorker() {
  const worker = {
    onmessage: null as ((event: MessageEvent<string>) => void) | null,
    postMessage: vi.fn(),
    terminate: vi.fn(),
  };
  vi.stubGlobal(
    'Worker',
    vi.fn(function Worker() {
      return worker;
    })
  );
  return { worker, client: DiagramWorkerClient.open()! };
}

it('reuses one worker for sequential diagrams and terminates when closed', async () => {
  const { worker, client } = openWorker();
  for (const source of ['graph LR\nA-->B', 'graph TD\nC-->D']) {
    const render = client.render(source);
    worker.onmessage?.(new MessageEvent('message', { data: '<svg />' }));
    expect(await render).toBe('<svg />');
    expect(worker.postMessage).toHaveBeenLastCalledWith(source);
  }
  client.close();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('terminates immediately when rendering is aborted', async () => {
  const { worker, client } = openWorker();
  const controller = new AbortController();
  const render = client.render('graph LR', controller.signal);
  controller.abort();
  expect(await render).toBeUndefined();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('times out a failed worker and leaves subsequent diagrams as code', async () => {
  vi.useFakeTimers();
  const { worker, client } = openWorker();
  const render = client.render('graph LR');
  await vi.runAllTimersAsync();
  expect(await render).toBeUndefined();
  expect(await client.render('graph TD')).toBeUndefined();
  expect(worker.postMessage).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});
