import { expect, it } from 'vitest';
import { hasRemoteBookVersionChanged } from '../cloudBookLoader';
it('detects remote file version changes across etag/rev, size, and mtime', () => {
  const local = {
    remoteEtag: 'etag-1',
    remoteRev: 'rev-1',
    remoteSize: 1000,
    remoteMtime: 5000,
    remoteLastModified: 5000,
  };
  expect(hasRemoteBookVersionChanged(local, { eTag: 'etag-1', size: 1000, mtime: 5000 })).toBe(
    false
  );
  expect(hasRemoteBookVersionChanged(local, { eTag: 'etag-2', size: 1000, mtime: 5000 })).toBe(
    true
  );
  expect(
    hasRemoteBookVersionChanged(
      { remoteSize: 1000, remoteMtime: 5000 },
      { size: 1400, mtime: 5000 }
    )
  ).toBe(true);
  expect(
    hasRemoteBookVersionChanged(
      { remoteSize: 1000, remoteMtime: 5000 },
      { size: 1000, mtime: 9000 }
    )
  ).toBe(true);
});
