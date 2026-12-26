import { useCallback, useRef } from 'preact/hooks';
import { CacheManager } from '@/storage/cacheManager';
import { getCloudSyncEngine } from '@/sync/currentEngine';
import { upsertLocalProgressIndexForBook } from '@/sync/localHistory';
import type { BookStateRecord } from '@/types/book';

export function useBookOpenRecorder(pathHash: string | undefined, automaticResume?: boolean) {
  const session = useRef({ pathHash, recorded: false });
  if (session.current.pathHash !== pathHash) {
    session.current = { pathHash, recorded: false };
  }
  return useCallback(
    async (openedPathHash: string, savedState?: BookStateRecord) => {
      if (automaticResume || session.current.recorded) return;
      session.current.recorded = true;
      await new CacheManager().touchBookOpened(openedPathHash);
      await upsertLocalProgressIndexForBook(openedPathHash, savedState).catch(() => {});
      await getCloudSyncEngine()
        ?.markProgressIndexDirty()
        .catch(() => {});
    },
    [automaticResume]
  );
}
