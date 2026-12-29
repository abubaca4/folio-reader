import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import {
  CloudStorageError,
  listSyncQueue,
  putBookMetadata,
  putBookState,
  putPersistedProgressIndex,
} from '@/storage';
import { CloudSyncEngine, PROGRESS_INDEX_PATH, SYNC_SETTINGS_PATH } from '../../syncEngine';

import {
  resetSyncEngineTestData,
  createMemorySyncProvider,
  withCreateOnlyHistory,
  makeBook,
} from './fixtures';

describe('Conditional history writes', () => {
  beforeEach(resetSyncEngineTestData);

  it('rejects upload-local if another device initialized the probed backend', async () => {
    const provider = withCreateOnlyHistory();
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    const probe = await engine.probeSyncBackend(provider);
    const bytes = gzipSync(JSON.stringify([{ bookId: 'theirs', p: 90, t: 20 }]));
    provider.files.set(PROGRESS_INDEX_PATH, bytes);
    expect(
      (await engine.switchSyncBackend(provider, 'upload-local', { preloadedProbe: probe }))
        .errorCode
    ).toBe('CONFLICT');
    expect(provider.files.get(PROGRESS_INDEX_PATH)).toEqual(bytes);
    expect(provider.files.has(SYNC_SETTINGS_PATH)).toBe(false);
  });

  it('uploads local history with create-only support and refuses to replace even an empty existing file', async () => {
    const provider = createMemorySyncProvider();
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    const local = {
      bookId: 'ours',
      contentHash: 'ours',
      fileName: 'ours.fb2',
      pathSuffix: 'ours.fb2',
      t: 10,
      p: 80,
    };
    await putPersistedProgressIndex([local]);
    provider.createSyncFile = vi.fn(async (path, data) => {
      if (provider.files.has(path))
        throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
      provider.files.set(path, data);
    });
    const write = vi.spyOn(provider, 'writeSyncFile');
    const empty = await engine.probeSyncBackend(provider);
    expect(empty.hasRemoteData).toBe(false);
    expect(
      (await engine.switchSyncBackend(provider, 'upload-local', { preloadedProbe: empty })).outcome
    ).toBe('synced');
    expect(await engine.readRemoteProgressIndex(provider)).toEqual([local]);
    expect(provider.createSyncFile).toHaveBeenCalledWith(
      PROGRESS_INDEX_PATH,
      expect.any(Uint8Array),
      'application/gzip'
    );
    expect(write).not.toHaveBeenCalledWith(
      PROGRESS_INDEX_PATH,
      expect.anything(),
      expect.anything()
    );

    provider.files.delete(SYNC_SETTINGS_PATH);
    const existing = gzipSync('[]');
    provider.files.set(PROGRESS_INDEX_PATH, existing);
    expect(await engine.probeSyncBackend(provider)).toMatchObject({
      hasRemoteData: true,
      remoteEntryCount: 0,
    });
    write.mockClear();
    expect(
      (await engine.switchSyncBackend(provider, 'upload-local', { preloadedProbe: empty }))
        .errorCode
    ).toBe('CONFLICT');
    expect(provider.files.get(PROGRESS_INDEX_PATH)).toBe(existing);
    expect(write).not.toHaveBeenCalled();
  });

  it('uses the observed revision for an empty file and does not retry a raced initialization as overwrite', async () => {
    const provider = createMemorySyncProvider();
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    provider.files.set(PROGRESS_INDEX_PATH, gzipSync('[]'));
    provider.readVersionedSyncFile = async (path) => ({
      data: await provider.readSyncFile(path),
      version: 'empty-revision',
    });
    const other = gzipSync(JSON.stringify({ entries: [], tombstones: { removed: 99 } }));
    provider.writeVersionedSyncFile = vi.fn(async (path, _bytes, expected) => {
      expect(expected).toBe('empty-revision');
      provider.files.set(path, other);
      throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
    });
    expect((await engine.switchSyncBackend(provider, 'upload-local')).errorCode).toBe('CONFLICT');
    expect(provider.writeVersionedSyncFile).toHaveBeenCalledTimes(1);
    expect(provider.files.get(PROGRESS_INDEX_PATH)).toEqual(other);
  });

  it.each(['readVersionedSyncFile', 'writeVersionedSyncFile'] as const)(
    'fails closed without %s, leaving the first open queued',
    async (missing) => {
      const provider = withCreateOnlyHistory();
      delete provider[missing];
      const book = makeBook({ syncBookId: 'book', contentHash: 'edition' });
      await putBookMetadata(book);
      const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
      expect(await engine.pullOpenedBookState(book, 0)).toEqual({ outcome: 'skipped' });
      expect(provider.files.size).toBe(0);
      expect(await listSyncQueue()).toMatchObject([{ pathHash: book.pathHash }]);
    }
  );

  it('uses the latest duplicate state during explicit local overwrite', async () => {
    const provider = createMemorySyncProvider();
    for (const [pathHash, updatedAt, percent] of [
      ['a', 200, 30],
      ['z', 100, 90],
    ] as const) {
      await putBookMetadata(makeBook({ pathHash, syncBookId: 'book', contentHash: 'edition' }));
      await putBookState({ pathHash, percent, updatedAt });
    }
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    expect((await engine.switchSyncBackend(provider, 'use-local')).outcome).toBe('synced');
    expect(await engine.readRemoteProgressIndex(provider)).toMatchObject([
      { p: 30, stateUpdatedAt: 200 },
    ]);
  });
});
