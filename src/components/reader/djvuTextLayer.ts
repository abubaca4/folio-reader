import type { DjvuPage } from '@/parsers/fixedPage/djvuSource';
import type { DjvuPageInfo, DjvuText } from '@/workers/djvuProtocol';

export function renderDjvuTextLayer(
  wrapper: HTMLElement,
  page: Pick<DjvuPageInfo, 'width' | 'height'>,
  text: DjvuText
): () => void {
  const document = wrapper.ownerDocument;
  const layer = document.createElement('div');
  layer.className = 'djvu-text-layer';
  const metrics = document.createElement('canvas').getContext('2d');
  if (metrics) metrics.font = '100px serif';
  const offsets = new WeakMap<Node, number>();
  let offset = 0;
  for (const zone of text.zones) {
    const value = zone.t.trim();
    if (!value || zone.w <= 0 || zone.h <= 0) continue;
    const span = document.createElement('span');
    const node = document.createTextNode(value);
    span.append(node);
    const start = text.plain.indexOf(value, offset);
    if (start >= 0) {
      offsets.set(node, start);
      offset = start + value.length;
    }
    span.style.left = (100 * zone.x) / page.width + '%';
    span.style.top = (100 * zone.y) / page.height + '%';
    const lines = value.split('\n');
    const fontHeight = zone.h / lines.length;
    span.style.fontSize = (100 * fontHeight) / page.height + 'cqh';
    if (metrics) {
      const naturalWidth = lines.reduce(
        (max, line) => Math.max(max, metrics.measureText(line).width),
        0
      );
      if (naturalWidth > 0)
        span.style.transform = `scaleX(${(100 * zone.w) / (naturalWidth * fontHeight)})`;
    }
    layer.append(span);
  }
  if (!layer.childElementCount) return () => {};
  wrapper.append(layer);

  const copy = (event: ClipboardEvent) => {
    if (
      event.target instanceof Element &&
      event.target.closest('input, textarea, [contenteditable]')
    )
      return;
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return;
    const range = selection.getRangeAt(0);
    const start = offsets.get(range.startContainer);
    const end = offsets.get(range.endContainer);
    if (start === undefined || end === undefined) return;
    event.clipboardData.setData(
      'text/plain',
      text.plain.slice(start + range.startOffset, end + range.endOffset)
    );
    event.preventDefault();
  };
  document.addEventListener('copy', copy);
  return () => {
    document.removeEventListener('copy', copy);
    layer.remove();
  };
}

export function mountDjvuText(wrapper: HTMLElement, page: DjvuPage) {
  let active = true;
  let dispose: (() => void) | undefined;
  void page
    .getText()
    .then((text) => {
      if (active && text) dispose = renderDjvuTextLayer(wrapper, page, text);
    })
    .catch(() => {
      // Missing OCR must leave the scan readable.
    });
  return () => {
    active = false;
    dispose?.();
  };
}
