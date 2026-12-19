import { expect, it, vi } from 'vitest';
import type { PDFPageProxy } from 'pdfjs-dist';
import { renderPdfTextLayer } from './pdfTextLayer';

const { render, cancel } = vi.hoisted(() => ({ render: vi.fn(), cancel: vi.fn() }));
vi.mock('@/parsers/fixedPage/pdfSource', () => ({
  loadPdfModule: async () => ({
    TextLayer: class {
      render = render;
      cancel = cancel;
    },
  }),
}));

function fixture() {
  const wrapper = document.createElement('div');
  wrapper.append(document.createElement('canvas'));
  const page = {
    userUnit: 2,
    getViewport: vi.fn(),
    streamTextContent: vi.fn(),
  } as unknown as PDFPageProxy;
  return { wrapper, page };
}

it('uses CSS scale for selection and disposes the layer on a page change', async () => {
  const { wrapper, page } = fixture();
  const dispose = renderPdfTextLayer(wrapper, page, 1.25);
  await vi.waitFor(() => expect(wrapper.children).toHaveLength(2));
  expect(page.getViewport).toHaveBeenCalledWith({ scale: 1.25 });
  expect(
    wrapper
      .querySelector<HTMLElement>('.pdf-text-layer')
      ?.style.getPropertyValue('--total-scale-factor')
  ).toBe('2.5');
  dispose();
  expect(cancel).toHaveBeenCalled();
  expect(wrapper.children).toHaveLength(1);
  expect(wrapper.querySelector('canvas')).toBeTruthy();
});

it('keeps the canvas usable when the PDF text stream fails', async () => {
  const { wrapper, page } = fixture();
  render.mockRejectedValueOnce(new Error('Invalid text stream'));
  const dispose = renderPdfTextLayer(wrapper, page, 1);
  await vi.waitFor(() => {
    expect(page.streamTextContent).toHaveBeenCalled();
    expect(wrapper.querySelector('.pdf-text-layer')).toBeNull();
  });
  expect(wrapper.querySelector('canvas')).toBeTruthy();
  dispose();
});

it('copies selected PDF runs in order with their explicit line breaks and spaces', async () => {
  const { wrapper, page } = fixture();
  document.body.append(wrapper);
  const dispose = renderPdfTextLayer(wrapper, page, 1);
  const selection = document.getSelection()!;

  try {
    await vi.waitFor(() => expect(wrapper.children).toHaveLength(2));
    const layer = wrapper.querySelector('.pdf-text-layer')!;
    layer.innerHTML =
      '<span class="markedContent"><span>Read inter</span><span>national</span></span>' +
      '<span>  edition</span><br><br><span>Next line and more</span>';
    const runs = layer.querySelectorAll('span:not(.markedContent)');
    const range = document.createRange();
    range.setStart(runs[0]!.firstChild!, 5);
    range.setEnd(runs[3]!.firstChild!, 9);
    selection.addRange(range);

    const clipboardData = new DataTransfer();
    const event = new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(clipboardData.getData('text/plain')).toBe('international  edition\n\nNext line');

    const input = document.createElement('input');
    wrapper.append(input);
    const inputCopy = new ClipboardEvent('copy', {
      clipboardData,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(inputCopy);
    expect(inputCopy.defaultPrevented).toBe(false);

    selection.removeAllRanges();
    selection.selectAllChildren(wrapper);
    const mixedCopy = new ClipboardEvent('copy', {
      clipboardData,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(mixedCopy);
    expect(mixedCopy.defaultPrevented).toBe(false);
  } finally {
    selection.removeAllRanges();
    dispose();
    wrapper.remove();
  }
});
