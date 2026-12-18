import { useEffect, useState } from 'preact/hooks';
import type { ImportedArchiveChoice } from '@/parsers/localImportHelper';
import { releaseUnownedSource } from '@/parsers/import/localSource';
import type { BookMetadata } from '@/types/book';

interface Choice extends ImportedArchiveChoice {
  cacheOnly?: boolean;
  pinAfterCache?: boolean;
  linkSource?: (member: BookMetadata) => Promise<BookMetadata>;
}

export function useArchiveChoice() {
  const state = useState<Choice | null>(null);
  const key = state[0]?.opfsKey;
  useEffect(
    () => () => {
      if (key) void releaseUnownedSource(key).catch(() => {});
    },
    [key]
  );
  return state;
}
