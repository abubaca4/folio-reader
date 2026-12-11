import { afterEach, describe, expect, it } from 'vitest';
import { clampToScreenSize } from './scrollChrome';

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
