import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BookMetadata } from '@/types/book';
import { PdfView } from './PdfView';

const book: BookMetadata = {
  pathHash: 'pdf-test',
  relativePath: 'test.pdf',
  fileName: 'test.pdf',
  format: 'pdf',
  title: 'Test PDF',
  authors: [],
  genres: [],
  chapterCount: 3,
  totalChars: 0,
  fileSize: 0,
  isPinned: false,
  lastOpenedAt: 0,
  addedAt: 0,
  toc: [],
};

let host: HTMLDivElement;
let now: number;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
  vi.restoreAllMocks();
});

function mount(index = 0) {
  const onPage = vi.fn();
  const onLocationChange = vi.fn();
  const showPage = (index: number) => act(() => {
    render(<PdfView book={book} index={index} onPage={onPage} onLocationChange={onLocationChange} />, host);
  });
  showPage(index);
  return { onPage, showPage, viewport: host.querySelector<HTMLDivElement>('.pdf-viewport')! };
}

function wheel(viewport: HTMLElement, deltaY: number, options: WheelEventInit = {}) {
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ...options });
  // Happy DOM's WheelEvent does not inherit modifier keys from MouseEvent.
  Object.assign(event, { ctrlKey: options.ctrlKey, metaKey: options.metaKey });
  act(() => { viewport.dispatchEvent(event); });
  return event;
}

it('turns in both directions, throttles repeat wheel input across page changes and respects book ends', () => {
  const { onPage, showPage, viewport } = mount();
  wheel(viewport, -100);
  expect(onPage).not.toHaveBeenCalled();

  expect(wheel(viewport, 100).defaultPrevented).toBe(true);
  expect(onPage).toHaveBeenLastCalledWith(1);
  showPage(1);
  now += 80;
  wheel(viewport, 100);
  expect(onPage).toHaveBeenCalledOnce();

  now += 300;
  wheel(viewport, 100);
  expect(onPage).toHaveBeenLastCalledWith(2);
  showPage(2);
  now += 300;
  wheel(viewport, 100);
  expect(onPage).toHaveBeenCalledTimes(2);

  wheel(viewport, -2, { deltaMode: WheelEvent.DOM_DELTA_LINE });
  expect(onPage).toHaveBeenCalledTimes(3);
  expect(onPage).toHaveBeenLastCalledWith(1);
});

it('keeps wheel panning native and turns at the edge after the pan gesture ends', () => {
  const { onPage, viewport } = mount(1);
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 600 },
  });
  viewport.scrollTop = 200;

  expect(wheel(viewport, 100).defaultPrevented).toBe(false);
  viewport.scrollTop = 300;
  now += 80;
  wheel(viewport, 100);
  now += 80;
  wheel(viewport, 100);
  expect(onPage).not.toHaveBeenCalled();

  now += 150;
  wheel(viewport, 100);
  expect(onPage).toHaveBeenCalledExactlyOnceWith(2);
});

it('zooms with Ctrl or Cmd and ignores horizontal wheel and page clicks', async () => {
  const { onPage, viewport } = mount();
  expect(wheel(viewport, 12, { deltaX: 100 }).defaultPrevented).toBe(false);
  act(() => viewport.click());

  expect(wheel(viewport, -100, { ctrlKey: true }).defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(host.querySelector('[data-testid="pdf-fit"]')?.textContent).toBe('120%'));
  expect(wheel(viewport, -100, { metaKey: true }).defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(host.querySelector('[data-testid="pdf-fit"]')?.textContent).toBe('144%'));
  expect(onPage).not.toHaveBeenCalled();
});
