import type { PDFPageProxy, TextLayer } from 'pdfjs-dist';
import { loadPdfModule } from '@/parsers/pdfParser';
import './pdfTextLayer.css';

export function renderPdfTextLayer(wrapper: HTMLElement, page: PDFPageProxy, scale: number): () => void {
  const container = document.createElement('div');
  container.className = 'pdf-text-layer';
  let active = true;
  let layer: TextLayer | undefined;

  void loadPdfModule().then(({ TextLayer }) => {
    if (!active) return;
    const viewport = page.getViewport({ scale });
    container.style.setProperty('--total-scale-factor', String(scale * page.userUnit));
    layer = new TextLayer({
      textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
      container,
      viewport,
    });
    wrapper.append(container);
    return layer.render();
  }).catch(() => {
    // An unavailable text layer must leave the rendered page usable.
    container.remove();
  });

  return () => {
    active = false;
    layer?.cancel();
    container.remove();
  };
}
