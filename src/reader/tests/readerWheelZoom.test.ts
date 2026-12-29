import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadDeviceSettings,
  putBookMetadata,
  putChaptersBatch,
  updateDeviceSettings,
} from '@/storage';
import { resolveReaderFontSizes } from '@/styles/themePresets';
import {
  makeMeta,
  renderLightReader,
  resetReaderTestState,
  waitForReaderLoaded,
} from './readerFixtures';

function wheel(target: Element, deltaY: number, options: WheelEventInit = {}) {
  const { ctrlKey = true, ...init } = options;
  const event = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    deltaY,
    ...init,
  });
  // Happy DOM's WheelEvent omits MouseEvent modifier fields.
  Object.defineProperty(event, 'ctrlKey', { value: ctrlKey });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('reader Ctrl+wheel font size', () => {
  beforeEach(resetReaderTestState);

  it('adjusts the existing size over text and margins and consumes the gesture at both limits', async () => {
    const meta = makeMeta({ chapterCount: 1, chapterIds: ['ch-0'], chapterWeights: [120] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter',
        html: '<p data-block="0">Body text <span contenteditable="true">editable</span></p>',
        charCount: 120,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const host = document.body.appendChild(document.createElement('div'));
    try {
      renderLightReader(host, meta.pathHash, false);
      await waitForReaderLoaded(host);
      const shell = host.querySelector('.reader-shell')!;
      const text = host.querySelector('.reader-prose p')!;
      const menu = host.querySelector<HTMLButtonElement>('[data-testid="reader-menu-btn"]')!;
      const readBody = () => resolveReaderFontSizes(loadDeviceSettings()).body;
      const { key, size, min, max } = readBody();

      expect(wheel(text, -100)).toBe(true);
      expect(readBody().size).toBe(size + 1);
      expect(wheel(shell, 3, { deltaMode: 1 })).toBe(true);
      expect(readBody().size).toBe(size);

      expect(wheel(text, -1, { deltaX: 100 })).toBe(false);
      expect(wheel(host.querySelector('[contenteditable]')!, -100)).toBe(false);
      expect(wheel(host, -100)).toBe(false);
      expect(wheel(menu, -100)).toBe(false);
      await act(() => menu.click());
      const drawer = host.querySelector('[data-testid="reader-drawer"]')!;
      expect(wheel(drawer, -100)).toBe(false);
      expect(readBody().size).toBe(size);
      await act(() => drawer.querySelector('button')!.click());

      for (const [limit, delta] of [
        [max, -100],
        [min, 100],
      ] as const) {
        updateDeviceSettings((prev) => ({ ...prev, [key]: limit }));
        expect(wheel(shell, delta)).toBe(true);
        expect(readBody().size).toBe(limit);
      }
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it.each(['pdf', 'djvu'] as const)(
    'leaves font size and outer-margin zoom alone for %s',
    async (format) => {
      const meta = makeMeta({ format, chapterCount: 1 });
      await putBookMetadata(meta);
      const host = document.body.appendChild(document.createElement('div'));
      try {
        renderLightReader(host, meta.pathHash, false);
        await vi.waitFor(() => expect(host.querySelector('.reader-pdf')).not.toBeNull());
        const initialSize = resolveReaderFontSizes(loadDeviceSettings()).body.size;
        expect(wheel(host.querySelector('.reader-pdf')!, -100)).toBe(false);
        expect(resolveReaderFontSizes(loadDeviceSettings()).body.size).toBe(initialSize);
      } finally {
        render(null, host);
        host.remove();
      }
    }
  );
});
