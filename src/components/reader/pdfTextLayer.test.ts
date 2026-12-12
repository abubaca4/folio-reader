import { expect, it, vi } from 'vitest';
import type { PDFPageProxy } from 'pdfjs-dist';
import { renderPdfTextLayer } from './pdfTextLayer';

const { render, cancel } = vi.hoisted(() => ({ render: vi.fn(), cancel: vi.fn() }));
vi.mock('@/parsers/pdfParser', () => ({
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
  const page = { userUnit: 2, getViewport: vi.fn(), streamTextContent: vi.fn() } as unknown as PDFPageProxy;
  return { wrapper, page };
}

it('uses CSS scale for selection and disposes the layer on a page change', async () => {
  const { wrapper, page } = fixture();
  const dispose = renderPdfTextLayer(wrapper, page, 1.25);
  await vi.waitFor(() => expect(wrapper.children).toHaveLength(2));
  expect(page.getViewport).toHaveBeenCalledWith({ scale: 1.25 });
  expect(wrapper.querySelector<HTMLElement>('.pdf-text-layer')?.style.getPropertyValue('--total-scale-factor')).toBe('2.5');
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
