import type { PDFPageProxy, TextLayer } from 'pdfjs-dist';
import { loadPdfModule } from '@/parsers/fixedPage/pdfSource';
import './pdfTextLayer.css';

export function renderPdfTextLayer(
  wrapper: HTMLElement,
  page: PDFPageProxy,
  scale: number
): () => void {
  const doc = wrapper.ownerDocument;
  const container = doc.createElement('div');
  container.className = 'pdf-text-layer';
  let active = true;
  let layer: TextLayer | undefined;

  function copySelection(event: ClipboardEvent) {
    if (event.defaultPrevented || !event.clipboardData) return;
    if (
      event.target instanceof HTMLElement &&
      (event.target.matches('input, textarea') || event.target.isContentEditable)
    )
      return;
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
    const range = selection.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) return;

    // Native clipboard serialization adds layout whitespace between positioned runs.
    // Copy the selected PDF text with the line breaks emitted by PDF.js.
    const contents = range.cloneContents();
    for (const lineBreak of contents.querySelectorAll('br')) {
      lineBreak.replaceWith(doc.createTextNode('\n'));
    }
    const text = contents.textContent;
    if (!text) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  }

  function removeContainer() {
    doc.removeEventListener('copy', copySelection);
    container.remove();
  }

  void loadPdfModule()
    .then(({ TextLayer }) => {
      if (!active) return;
      const viewport = page.getViewport({ scale });
      container.style.setProperty('--total-scale-factor', String(scale * page.userUnit));
      layer = new TextLayer({
        textContentSource: page.streamTextContent({
          includeMarkedContent: true,
          disableNormalization: true,
        }),
        container,
        viewport,
      });
      wrapper.append(container);
      // Copy can target the document body even when the selection is in the layer.
      doc.addEventListener('copy', copySelection);
      return layer.render();
    })
    .catch(() => {
      // An unavailable text layer must leave the rendered page usable.
      removeContainer();
    });

  return () => {
    active = false;
    layer?.cancel();
    removeContainer();
  };
}
