import type { LocalFileStore } from '@/platform/types';
import type { BookMetadata } from '@/types/book';
import { deleteBookContentData, getFolioDB, listBooks } from '../db';

const prefix = 'stage:locked:';

async function hold(locks: LockManager, key: string) {
  let release!: () => void;
  const lifetime = new Promise<void>((resolve) => {
    release = resolve;
  });
  await new Promise<void>((resolve, reject) => {
    locks
      .request(key, () => {
        resolve();
        return lifetime;
      })
      .catch(reject);
  });
  return release;
}

async function discardStage(store: LocalFileStore, key: string) {
  const { meta, releasedKey } = await deleteBookContentData(key);
  const id = key.split(':')[2];
  if (meta && id && releasedKey?.startsWith('raw_replacement_' + id + '_')) {
    await store.deleteFile(releasedKey);
  }
}

// Unlocked fallback sessions cannot prove another tab has exited. Only collect
// jobs created while holding a Web Lock and only after acquiring it ourselves.
export async function recoverStages(store: LocalFileStore, locks: LockManager) {
  const db = await getFolioDB();
  const keys = await db.getAllKeys('books', IDBKeyRange.bound(prefix, prefix + '\uffff'));
  for (const key of keys) {
    await locks.request(key, { ifAvailable: true }, async (lock) => {
      if (lock) await discardStage(store, key);
    });
  }
}

export async function beginStage(
  store: LocalFileStore,
  target: Pick<BookMetadata, 'format'>,
  source: { fileName: string; borrowedKey?: string },
  locks = globalThis.navigator?.locks
) {
  if (locks) await recoverStages(store, locks).catch(() => {});
  const id = crypto.randomUUID();
  const pathHash = (locks ? prefix : 'stage:private:') + id;
  const relativePath = 'staged-book/' + id + '/' + source.fileName;
  const opfsKey = source.borrowedKey ?? 'raw_replacement_' + id + '_' + source.fileName;
  const release = locks ? await hold(locks, pathHash) : () => {};
  try {
    const db = await getFolioDB();
    // A hidden marker makes incomplete writes discoverable even before the
    // archive member or the parser's final metadata is known.
    await db.add('books', {
      pathHash,
      relativePath,
      opfsKey,
      format: target.format,
      fileName: source.fileName,
      title: '',
      authors: [],
      genres: [],
      toc: [],
      chapterCount: 0,
      totalChars: 0,
      fileSize: 0,
      isPinned: false,
      cachedWithoutReading: true,
      addedAt: Date.now(),
      lastOpenedAt: 0,
    });
  } catch (error) {
    release();
    throw error;
  }
  return {
    pathHash,
    relativePath,
    opfsKey,
    release,
    async discard() {
      try {
        await discardStage(store, pathHash);
      } finally {
        release();
      }
    },
  };
}

export async function protectedOwners(book: BookMetadata) {
  const outerPath = book.relativePath.split('::')[0];
  const related = (await listBooks()).filter(
    (candidate) => candidate.relativePath.split('::')[0] === outerPath
  );
  const db = await getFolioDB();
  const keys = related.map((candidate) => candidate.opfsKey).concat(book.opfsKey);
  const owners = await Promise.all(
    [...new Set(keys)].flatMap((key) =>
      key ? [db.getAllKeysFromIndex('books', 'by-opfsKey', key)] : []
    )
  );
  return [
    ...new Set([
      book.pathHash,
      ...related.map((candidate) => candidate.pathHash),
      ...owners.flat(),
    ]),
  ];
}
