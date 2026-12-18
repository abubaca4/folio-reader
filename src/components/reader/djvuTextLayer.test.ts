import { expect, it, vi } from 'vitest';
import { mountDjvuText, renderDjvuTextLayer } from './djvuTextLayer';

it('positions DjVu OCR at the scan coordinates and copies the original separators', () => {
  const canvasContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const wrapper = document.createElement('div');
  document.body.append(wrapper);
  const dispose = renderDjvuTextLayer(
    wrapper,
    { width: 100, height: 200 },
    {
      plain: 'Hello  world\nNext line',
      zones: [
        { t: 'Hello', x: 10, y: 20, w: 20, h: 10 },
        { t: 'world', x: 40, y: 20, w: 20, h: 10 },
        { t: 'Next line', x: 10, y: 40, w: 50, h: 10 },
      ],
    }
  );
  const selection = document.getSelection()!;
  try {
    const spans = wrapper.querySelectorAll<HTMLElement>('span');
    expect(spans).toHaveLength(3);
    expect(spans[0]!.style.left).toBe('10%');
    expect(spans[0]!.style.top).toBe('10%');
    const range = document.createRange();
    range.setStart(spans[0]!.firstChild!, 2);
    range.setEnd(spans[2]!.firstChild!, 4);
    selection.addRange(range);
    const clipboardData = new DataTransfer();
    const event = new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true });
    wrapper.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(clipboardData.getData('text/plain')).toBe('llo  world\nNext');
    dispose();
    expect(wrapper.childElementCount).toBe(0);
  } finally {
    selection.removeAllRanges();
    dispose();
    wrapper.remove();
    canvasContext.mockRestore();
  }
});

it('ignores OCR delivered after leaving a page', async () => {
  const wrapper = document.createElement('div');
  const text = Promise.resolve({ plain: 'Hi', zones: [{ t: 'Hi', x: 1, y: 1, w: 20, h: 20 }] });
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  try {
    const dispose = mountDjvuText(wrapper, {
      width: 100,
      height: 100,
      getText: () => text,
      render: vi.fn(),
      cleanup: vi.fn(),
    });
    dispose();
    await text;
    expect(context).not.toHaveBeenCalled();
    expect(wrapper.childElementCount).toBe(0);
  } finally {
    context.mockRestore();
  }
});
