import { useEffect, useState } from 'preact/hooks';
import type { ImportedArchiveChoice } from '@/parsers/import/localFile';
import { releaseUnownedSource } from '@/parsers/import/localSource';
import type { OpenCloudBookResult } from '@/sync/cloudBookLoader';
import type { ZipCodepage } from '@/types/book';

interface Choice extends ImportedArchiveChoice {
  zipCodepage?: ZipCodepage;
  cacheOnly?: boolean;
  selectMember?: Extract<OpenCloudBookResult, { kind: 'archive-directory' }>['selectMember'];
  release?: () => Promise<void>;
}

export function offerCloudArchive(
  archive: Extract<OpenCloudBookResult, { kind: 'archive-directory' }>,
  setChoice: (choice: Choice) => void,
  isCurrent: boolean,
  cacheOnly?: boolean
) {
  if (!isCurrent) {
    void archive.release().catch(() => {});
    return;
  }
  setChoice({ ...archive, cacheOnly });
}

export function useArchiveChoice() {
  const state = useState<Choice | null>(null);
  const { opfsKey, release } = state[0] ?? {};
  useEffect(
    () => () => {
      if (release) void release().catch(() => {});
      else if (opfsKey) void releaseUnownedSource(opfsKey).catch(() => {});
    },
    [opfsKey, release]
  );
  return state;
}
