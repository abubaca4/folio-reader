export const SYNC_CACHE_INDEX_IDB_KEY = 'progressIndex';
export const SYNC_CACHE_TOMBSTONES_IDB_KEY = 'tombstones';

let persistedProgressIndexRev = 0;

export function getPersistedProgressIndexRevision(): number {
  return persistedProgressIndexRev;
}

export function advanceProgressIndexRevision(): void {
  persistedProgressIndexRev += 1;
}
