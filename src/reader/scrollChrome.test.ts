import { afterEach, describe, expect, it } from 'vitest';
import { clampToScreenSize, normalizePagedOffset } from './scrollChrome';

const originalScreen = window.screen;
const originalVisualViewport = window.visualViewport;

function stubScreen(width: number, height: number, scale = 1) {
  Object.defineProperty(window, 'screen', {
    value: { width, height },
    configurable: true,
  });
  Object.defineProperty(window, 'visualViewport', {
    value: { scale },
    configurable: true,
  });
}

afterEach(() => {
  Object.defineProperty(window, 'screen', { value: originalScreen, configurable: true });
  Object.defineProperty(window, 'visualViewport', { value: originalVisualViewport, configurable: true });
});

describe('clampToScreenSize', () => {
  it('clamps an expanded full-page-screenshot viewport to the physical screen', () => {
    stubScreen(400, 800, 1);
    expect(clampToScreenSize(400, 3000)).toEqual([400, 800]);
    expect(clampToScreenSize(300, 700)).toEqual([300, 700]);
  });

  it('scales the limit by the visual viewport scale (zoomed-out desktop mode)', () => {
    stubScreen(400, 800, 0.5);
    expect(clampToScreenSize(700, 4000)).toEqual([700, 1600]);
  });

  it('passes through sizes near a lagging screen report (fullscreen transition)', () => {
    // Firefox can report the pre-transition window size as `screen` while
    // already fullscreen; a normal fullscreen stage height above that stale
    // value (but nowhere near an expanded-viewport blowup) must not clamp.
    stubScreen(1000, 700, 1);
    expect(clampToScreenSize(760, 1134)).toEqual([760, 1134]);
  });
});

describe('normalizePagedOffset', () => {
  it('carries overflowing lines into the next page', () => {
    expect(normalizePagedOffset(0, 1250, 600, 5)).toEqual({ pageIndex: 2, lineOffset: 50, boundary: null });
    expect(normalizePagedOffset(1, -10, 600, 5)).toEqual({ pageIndex: 0, lineOffset: 590, boundary: null });
  });

  it('reports chapter boundaries past the first/last page', () => {
    expect(normalizePagedOffset(0, -1, 600, 3)).toEqual({ pageIndex: 0, lineOffset: 0, boundary: 'prev-chapter' });
    expect(normalizePagedOffset(2, 600, 600, 3)).toEqual({ pageIndex: 2, lineOffset: 0, boundary: 'next-chapter' });
    expect(normalizePagedOffset(1, 59, 60, 3)).toEqual({ pageIndex: 1, lineOffset: 59, boundary: null });
  });
});
