import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeUpdate } from './observeUpdate';

class TestWorker extends EventTarget {
  state: ServiceWorkerState = 'installing';
  postMessage = vi.fn();

  change(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

class TestChannel {
  static channels: TestChannel[] = [];
  port1 = {
    close: vi.fn(),
    onmessage: (_event: MessageEvent<unknown>) => {},
  };
  port2 = { close: vi.fn() };

  constructor() {
    TestChannel.channels.push(this);
  }

  send(data: unknown) {
    this.port1.onmessage(new MessageEvent('message', { data }));
  }
}

function setup(controller: TestWorker | null, installing: TestWorker | null = null) {
  const registration = Object.assign(new EventTarget(), { installing });
  const serviceWorker = { controller };
  const show = vi.fn();
  const reload = vi.fn();
  const stop = observeUpdate(
    registration as unknown as ServiceWorkerRegistration,
    serviceWorker as unknown as ServiceWorkerContainer,
    show,
    reload
  );
  return {
    show,
    reload,
    stop,
    install(worker: TestWorker) {
      registration.installing = worker;
      registration.dispatchEvent(new Event('updatefound'));
    },
  };
}

describe('observeUpdate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('MessageChannel', TestChannel);
    TestChannel.channels = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('leaves uncontrolled first installs alone', () => {
    const worker = new TestWorker();
    const { install, show, reload, stop } = setup(null, worker);
    install(worker);
    worker.change('activated');
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    stop();
  });

  it('requests a snapshot for a replacement already installing and waits for automatic reload', () => {
    const worker = new TestWorker();
    const { install, show, reload, stop } = setup(new TestWorker(), worker);
    const [channel] = TestChannel.channels;
    expect(show).toHaveBeenLastCalledWith('installing');
    expect(worker.postMessage).toHaveBeenCalledWith('folio-update-progress', [channel!.port2]);
    install(worker);
    expect(worker.postMessage).toHaveBeenCalledOnce();
    channel!.send({ completed: 42, total: 45 });
    expect(show).toHaveBeenLastCalledWith({ completed: 42, total: 45 });
    channel!.send({ completed: 45, total: 45 });
    worker.change('installed');
    worker.change('activating');
    expect(reload).not.toHaveBeenCalled();
    worker.change('activated');
    expect(reload).toHaveBeenCalledOnce();
    expect(show).toHaveBeenLastCalledWith({ completed: 45, total: 45 });
    stop();
    expect(channel!.port1.close).toHaveBeenCalledOnce();
    expect(show).toHaveBeenLastCalledWith(null);
  });

  it('releases the dialog on failure and accepts a different installing worker', () => {
    const { install, show, reload, stop } = setup(new TestWorker());
    const failed = new TestWorker();
    install(failed);
    const [oldChannel] = TestChannel.channels;
    failed.change('redundant');
    expect(oldChannel!.port1.close).toHaveBeenCalledOnce();
    expect(show).toHaveBeenLastCalledWith(null);

    const retry = new TestWorker();
    install(retry);
    const currentChannel = TestChannel.channels[1]!;
    currentChannel.send({ completed: 0, total: 5 });
    oldChannel!.send({ completed: 100, total: 100 });
    failed.change('redundant');
    expect(show).toHaveBeenLastCalledWith({ completed: 0, total: 5 });
    currentChannel.send({ completed: 1, total: 5 });
    expect(show).toHaveBeenLastCalledWith({ completed: 1, total: 5 });
    expect(reload).not.toHaveBeenCalled();
    retry.change('activated');
    expect(reload).toHaveBeenCalledOnce();
    stop();
  });

  it('keeps waiting while files advance, then stops on stale, invalid or missing progress', () => {
    const worker = new TestWorker();
    const { install, show, reload, stop } = setup(new TestWorker());
    install(worker);
    const [channel] = TestChannel.channels;
    vi.advanceTimersByTime(29_000);
    channel!.send({ completed: 2, total: 4 });
    vi.advanceTimersByTime(29_000);
    channel!.send({ completed: 1, total: 4 });
    channel!.send({ completed: 2, total: 4 });
    channel!.send({ completed: 3, total: 5 });
    channel!.send({ completed: 3.5, total: 4 });
    channel!.send({ completed: 5, total: 4 });
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith({ completed: 2, total: 4 });
    vi.advanceTimersByTime(1_000);
    expect(show).toHaveBeenLastCalledWith(null);
    channel!.send({ completed: 4, total: 4 });
    install(worker);
    expect(show).toHaveBeenCalledTimes(3);
    expect(reload).not.toHaveBeenCalled();
    worker.change('activated');
    expect(reload).toHaveBeenCalledOnce();
    stop();
  });

  it('releases immediately if the worker cannot receive a progress port', () => {
    const worker = new TestWorker();
    worker.postMessage.mockImplementation(() => {
      throw new DOMException('Cannot transfer', 'DataCloneError');
    });
    const { show, stop } = setup(new TestWorker(), worker);
    const [channel] = TestChannel.channels;
    expect(channel!.port2.close).toHaveBeenCalledOnce();
    expect(show).toHaveBeenLastCalledWith(null);
    stop();
  });

  it('releases the indeterminate dialog if the worker never starts reporting', () => {
    const { show, stop } = setup(new TestWorker(), new TestWorker());
    expect(show).toHaveBeenLastCalledWith('installing');
    vi.advanceTimersByTime(30_000);
    expect(show).toHaveBeenLastCalledWith(null);
    stop();
  });
});
