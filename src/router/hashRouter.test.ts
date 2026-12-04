import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatHashRoute, parseHashRoute, resolveStartupRoute } from './hashRouter';
import {
  getActiveOverlayCountForTests,
  pushOverlayHistoryEntry,
  removeOverlayHistoryEntry,
  resetOverlayHistoryForTests,
} from './overlayHistory';

describe('hashRouter', () => {
  it('parses empty and known routes', () => {
    expect(parseHashRoute('')).toEqual({ name: 'library' });
    expect(parseHashRoute('#/')).toEqual({ name: 'library' });
    expect(parseHashRoute('#/library')).toEqual({ name: 'library' });
    expect(parseHashRoute('#/settings')).toEqual({ name: 'settings' });
    expect(parseHashRoute('#/reader')).toEqual({ name: 'reader' });
    expect(parseHashRoute('#/reader/abc123')).toEqual({ name: 'reader', pathHash: 'abc123' });
  });

  it('formats routes consistently', () => {
    expect(formatHashRoute({ name: 'library' })).toBe('#/library');
    expect(formatHashRoute({ name: 'settings' })).toBe('#/settings');
    expect(formatHashRoute({ name: 'reader' })).toBe('#/reader');
    expect(formatHashRoute({ name: 'reader', pathHash: 'deadbeef' })).toBe('#/reader/deadbeef');
  });

  it('resolves startup route to last opened book when hash is empty, else honors explicit route or library fallback', async () => {
    await expect(resolveStartupRoute('', async () => 'book-99')).resolves.toEqual({
      name: 'reader',
      pathHash: 'book-99',
    });
    await expect(resolveStartupRoute('#/', async () => 'book-99')).resolves.toEqual({
      name: 'reader',
      pathHash: 'book-99',
    });
    await expect(resolveStartupRoute('', async () => undefined)).resolves.toEqual({
      name: 'library',
    });
    await expect(resolveStartupRoute('#/settings', async () => 'book-99')).resolves.toEqual({
      name: 'settings',
    });
    await expect(resolveStartupRoute('#/library', async () => 'book-99')).resolves.toEqual({
      name: 'library',
    });
  });
});

describe('overlayHistory back-stack', () => {
  beforeEach(() => {
    resetOverlayHistoryForTests();
    window.history.replaceState({}, '', '#/reader/test-book');
  });

  it('closes only the topmost overlay on popstate without leaving the current route', () => {
    const closeInfo = vi.fn();
    const closeLightbox = vi.fn();

    const infoId = pushOverlayHistoryEntry(closeInfo);
    expect(getActiveOverlayCountForTests()).toBe(1);
    expect(window.history.state.folioOverlayDepth).toBe(1);

    const lightboxId = pushOverlayHistoryEntry(closeLightbox);
    expect(getActiveOverlayCountForTests()).toBe(2);
    expect(window.history.state.folioOverlayDepth).toBe(2);

    // Simulate user swiping Back from depth 2 -> depth 1
    window.history.replaceState({ folioOverlayId: infoId, folioOverlayDepth: 1 }, '', '#/reader/test-book');
    window.dispatchEvent(
      new PopStateEvent('popstate', { state: { folioOverlayId: infoId, folioOverlayDepth: 1 } })
    );
    expect(closeLightbox).toHaveBeenCalledTimes(1);
    expect(closeInfo).not.toHaveBeenCalled();
    expect(getActiveOverlayCountForTests()).toBe(1);

    // Cleanup for already-popped lightbox does not trigger double navigation
    const backSpy = vi.spyOn(window.history, 'back');
    removeOverlayHistoryEntry(lightboxId);
    expect(backSpy).not.toHaveBeenCalled();

    // Second Back swipe pops depth 1 -> depth 0 (Reader stays at #/reader/test-book)
    window.history.replaceState({}, '', '#/reader/test-book');
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    expect(closeInfo).toHaveBeenCalledTimes(1);
    expect(getActiveOverlayCountForTests()).toBe(0);
    expect(window.location.hash).toBe('#/reader/test-book');

    removeOverlayHistoryEntry(infoId);
    backSpy.mockRestore();
  });

  it('reuses history entry on same-tick overlay replacement and pops cleanly on UI close', async () => {
    const closeDrawer = vi.fn();
    const closeInfo = vi.fn();
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {});

    try {
      const drawerId = pushOverlayHistoryEntry(closeDrawer);
      expect(window.history.state.folioOverlayDepth).toBe(1);

      // Same-tick close drawer + open info (e.g. clicking Book Info inside Drawer)
      removeOverlayHistoryEntry(drawerId);
      const infoId = pushOverlayHistoryEntry(closeInfo);
      await new Promise((r) => setTimeout(r, 10));

      expect(replaceSpy).toHaveBeenCalled();
      expect(backSpy).not.toHaveBeenCalled();
      expect(window.history.state.folioOverlayDepth).toBe(1);
      expect(getActiveOverlayCountForTests()).toBe(1);

      // Closing info via UI triggers a single history.back()
      removeOverlayHistoryEntry(infoId);
      await new Promise((r) => setTimeout(r, 10));
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(getActiveOverlayCountForTests()).toBe(0);
    } finally {
      replaceSpy.mockRestore();
      backSpy.mockRestore();
    }
  });

  it('does not call history.back() if the route hash already changed before overlay unmount', async () => {
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    try {
      const id = pushOverlayHistoryEntry(() => {});
      window.history.pushState({}, '', '#/library');
      removeOverlayHistoryEntry(id);
      await new Promise((r) => setTimeout(r, 10));
      expect(backSpy).not.toHaveBeenCalled();
    } finally {
      backSpy.mockRestore();
    }
  });
});
