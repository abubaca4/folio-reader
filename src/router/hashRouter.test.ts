import { describe, expect, it } from 'vitest';
import { formatHashRoute, parseHashRoute } from './hashRouter';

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
});
