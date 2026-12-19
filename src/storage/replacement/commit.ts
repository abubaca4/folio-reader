import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { LocalFileStore } from '@/platform/types';
import type { ProgressIndexEntry } from '@/sync/bookIdentity';
import { parserVersion } from '@/parsers/core/parserVersion';
import { getFolioDB, SYNC_CACHE_INDEX_IDB_KEY } from '../db';

interface StateChange {
  missingDjvuSource?: boolean;
  validateIndex?: (entries: ProgressIndexEntry[]) => boolean;
  expected: BookStateRecord | undefined;
  next: BookStateRecord | undefined;
}

const editionFields = [
  'cacheGeneration',
  'parserVersion',
  'format',
  'opfsKey',
  'contentHash',
  'archiveInnerPath',
  'zipCodepage',
  'relativePath',
  'fileSize',
  'addedAt',
  'chapterCount',
  'textEncoding',
  'textEncodingFingerprint',
  'textEncodingUpdatedAt',
  'sourceId',
  'sourceUri',
  'syncBookId',
  'remoteEtag',
  'remoteRev',
  'remoteSize',
  'remoteMtime',
  'remoteLastModified',
  'providerHash',
] as const satisfies readonly (keyof BookMetadata)[];

function conflict(): never {
  throw new DOMException('Cached book changed', 'AbortError');
}

export type EditionIdentity = Pick<
  BookMetadata,
  'addedAt' | 'cacheGeneration' | 'opfsKey' | 'parserVersion' | 'pathHash'
>;

export function isSameCachedEdition(
  expected: EditionIdentity,
  current?: BookMetadata
): current is BookMetadata {
  return (
    current !== undefined &&
    current.pathHash === expected.pathHash &&
    current.cacheGeneration === expected.cacheGeneration &&
    current.opfsKey === expected.opfsKey &&
    current.parserVersion === expected.parserVersion &&
    current.addedAt === expected.addedAt
  );
}

function verifyTarget(
  original: BookMetadata,
  saved: BookMetadata | undefined,
  create: boolean,
  parsed: BookMetadata,
  state?: StateChange
) {
  if (create) {
    if (saved) conflict();
    return original;
  }
  if (!matchesReplacementEdition(original, saved)) conflict();
  if (!state?.missingDjvuSource && (parsed.parserVersion ?? -1) < (saved.parserVersion ?? -1))
    conflict();
  return saved;
}

export function matchesReplacementEdition(
  original: BookMetadata,
  saved?: BookMetadata
): saved is BookMetadata {
  return saved !== undefined && editionFields.every((key) => saved[key] === original[key]);
}

export class DjvuOutlineReplacementError extends Error {
  constructor() {
    super('DjVu outline could not be read');
  }
}

export async function guardDjvuReplacement(
  existing: BookMetadata | undefined,
  parsed: BookMetadata,
  store: LocalFileStore
) {
  if (parsed.format !== 'djvu' || parsed.parserVersion !== undefined || !existing) return false;
  if (existing.opfsKey && (await store.exists(existing.opfsKey)))
    throw new DjvuOutlineReplacementError();
  return (
    existing.format === 'djvu' &&
    parsed.opfsKey !== existing.opfsKey &&
    (existing.parserVersion ?? 0) <= parserVersion('djvu')
  );
}

/** Re-key staged records and publish the winning edition in one transaction. */
export async function commitBookReplacement(
  original: BookMetadata,
  parsed: BookMetadata,
  update: (parsed: BookMetadata, current: BookMetadata) => BookMetadata,
  signal?: AbortSignal,
  createIfMissing = false,
  state?: StateChange
) {
  const db = await getFolioDB();
  const pathHash = original.pathHash;
  if (pathHash === parsed.pathHash) throw Error('Replacement requires a separate staging key');
  signal?.throwIfAborted();
  const tx = db.transaction(
    ['books', 'chapters', 'footnotes', 'assets', 'states', 'syncCache'],
    'readwrite'
  );
  const books = tx.objectStore('books');
  const range = IDBKeyRange.bound([pathHash], [pathHash, []], false, true);
  async function moveRecords(storeName: 'chapters' | 'footnotes' | 'assets') {
    const store = tx.objectStore(storeName);
    await store.delete(range);
    let cursor = await store.index('by-pathHash').openCursor(parsed.pathHash);
    while (cursor) {
      await store.put({ ...cursor.value, pathHash });
      await cursor.delete();
      cursor = await cursor.continue();
    }
  }

  async function applyState(change: StateChange) {
    const states = tx.objectStore('states');
    const current = await states.get(pathHash);
    if (JSON.stringify(current) !== JSON.stringify(change.expected))
      throw new DOMException('Reading position changed during replacement', 'AbortError');
    if (change.validateIndex) {
      const row = await tx.objectStore('syncCache').get(SYNC_CACHE_INDEX_IDB_KEY);
      if (!change.validateIndex(Array.isArray(row?.value) ? row.value : [])) conflict();
    }
    if (change.next) await states.put({ ...change.next, pathHash });
  }

  const abort = () => {
    try {
      tx.abort();
    } catch {
      /* Already committed or aborted by IndexedDB. */
    }
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const current = verifyTarget(
      original,
      await books.get(pathHash),
      createIfMissing,
      parsed,
      state
    );
    if (state) await applyState(state);
    await Promise.all([moveRecords('chapters'), moveRecords('footnotes'), moveRecords('assets')]);
    signal?.throwIfAborted();
    const renamedMember =
      current.archiveInnerPath && parsed.archiveInnerPath !== current.archiveInnerPath
        ? parsed.archiveInnerPath
        : undefined;
    const metadata = {
      ...update(parsed, current),
      pathHash,
      cacheGeneration: crypto.randomUUID(),
      parserVersion: parsed.parserVersion,
      relativePath: renamedMember
        ? `${original.relativePath.split('::')[0]}::${renamedMember}`
        : original.relativePath,
      opfsKey: parsed.opfsKey,
      lastOpenedAt: current.lastOpenedAt,
      cachedWithoutReading: current.cachedWithoutReading,
      addedAt: current.addedAt,
      isPinned: current.isPinned,
    };
    await books.put(metadata);
    await books.delete(parsed.pathHash);
    const releasedKey =
      original.opfsKey && !(await books.index('by-opfsKey').count(original.opfsKey))
        ? original.opfsKey
        : undefined;
    await tx.done;
    return { metadata, releasedKey };
  } catch (error) {
    abort();
    await tx.done.catch(() => {});
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
