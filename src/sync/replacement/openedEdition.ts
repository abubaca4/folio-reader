import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { getFolioDB } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import type { BookMetadata } from '@/types/book';

export async function readCachedEdition(pathHash: string, expected?: BookMetadata) {
  const tx = (await getFolioDB()).transaction(['books', 'states']);
  const [metadata, state] = await Promise.all([
    tx.objectStore('books').get(pathHash),
    tx.objectStore('states').get(pathHash),
  ]);
  await tx.done;
  if (!metadata || (expected && !isSameCachedEdition(expected, metadata))) return;
  return { metadata, state };
}

export async function linkCloudEdition(
  edition: BookMetadata,
  validateSource: () => boolean,
  update: (current: BookMetadata) => BookMetadata
) {
  const tx = (await getFolioDB()).transaction('books', 'readwrite');
  const current = await tx.store.get(edition.pathHash);
  if (!current || !isSameCachedEdition(edition, current) || !validateSource())
    throw new DOMException('Cached book changed', 'AbortError');
  const updated = update(current);
  await tx.store.put(updated);
  await tx.done;
  return updated;
}

export async function restoreCloudEditionState(edition: BookMetadata) {
  const tx = (await getFolioDB()).transaction(['books', 'states'], 'readwrite');
  const states = tx.objectStore('states');
  const current = await tx.objectStore('books').get(edition.pathHash);
  if (!isSameCachedEdition(edition, current)) return;
  const state = await states.get(edition.pathHash);
  if (!state?.anchor) return state;
  const chapterIndex = resolveChapterIndexForAnchor(edition, state.anchor);
  if (chapterIndex === state.anchor.chapterIndex) return state;
  const next = { ...state, anchor: { ...state.anchor, chapterIndex } };
  await states.put(next);
  await tx.done;
  return next;
}

export function matchesHistoryEdition(
  meta: BookMetadata,
  latest?: BookMetadata
): latest is BookMetadata {
  return (
    isSameCachedEdition(meta, latest) &&
    latest.contentHash === meta.contentHash &&
    latest.sourceUri === meta.sourceUri
  );
}
