import { describe, expect, it } from 'vitest';
import { formatHashRoute, parseHashRoute, resolveStartupRoute } from './hashRouter';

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
