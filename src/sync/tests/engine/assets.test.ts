import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import {
  deleteCustomAsset,
  getCustomAsset,
  getCustomAssetRaw,
  importCustomFontFile,
  listCustomAssets,
  putBookMetadata,
  putBookState,
  putCustomAsset,
} from '@/storage';
import type { SyncProvider } from '@/storage/providers';
import {
  ASSETS_MANIFEST_PATH,
  mergeAssetManifests,
  syncCustomAssetsWithProvider,
  type SyncedAssetManifestEntry,
  type MergedAssetManifestPlan,
} from '../../assetSync';
import { CloudSyncEngine, PROGRESS_INDEX_PATH } from '../../syncEngine';

import {
  resetSyncEngineTestData,
  createMemorySyncProvider,
  withCreateOnlyHistory,
  makeBook,
} from './fixtures';

describe('Synced custom assets', () => {
  beforeEach(resetSyncEngineTestData);

  it('plans asset manifest transfers, tombstones, and oversized exclusions', () => {
    const plan: MergedAssetManifestPlan = mergeAssetManifests(
      [
        {
          id: 'font-Upload.woff2',
          kind: 'font',
          name: 'Upload',
          mimeType: 'font/woff2',
          size: 500,
          sha256: 'sha-up',
          updatedAt: 2000,
        },
        {
          id: 'bg-Same.png',
          kind: 'background',
          name: 'Same',
          mimeType: 'image/png',
          size: 400,
          sha256: 'sha-same',
          updatedAt: 1500,
        },
        {
          id: 'font-DeletedLocal.ttf',
          kind: 'font',
          name: 'DeletedLocal',
          mimeType: 'font/ttf',
          size: 0,
          sha256: 'sha-del-l',
          updatedAt: 5000,
          deleted: true,
        },
        {
          id: 'bg-TooBig.png',
          kind: 'background',
          name: 'TooBig',
          mimeType: 'image/png',
          size: 11 * 1024 * 1024,
          sha256: 'sha-big',
          updatedAt: 6000,
        },
      ],
      [
        {
          id: 'bg-Same.png',
          kind: 'background',
          name: 'Same',
          mimeType: 'image/png',
          size: 400,
          sha256: 'sha-same',
          updatedAt: 1500,
        },
        {
          id: 'bg-RemoteNew.webp',
          kind: 'background',
          name: 'RemoteNew',
          mimeType: 'image/webp',
          size: 700,
          sha256: 'sha-dl',
          updatedAt: 3000,
        },
        {
          id: 'font-DeletedLocal.ttf',
          kind: 'font',
          name: 'DeletedLocal',
          mimeType: 'font/ttf',
          size: 300,
          sha256: 'sha-del-l',
          updatedAt: 2000,
        },
      ]
    );
    expect(plan.toUpload.map((e) => e.id)).toEqual(['font-Upload.woff2']);
    expect(plan.toDownload.map((e) => e.id)).toEqual(['bg-RemoteNew.webp']);
    expect(plan.toDeleteRemotely.map((e) => e.id)).toEqual(['font-DeletedLocal.ttf']);
    expect(plan.oversizedLocalIds).toEqual(['bg-TooBig.png']);
    expect(plan.mergedEntries.some((e) => e.id === 'bg-TooBig.png')).toBe(false);
  });

  it('syncs asset deltas, isolates failures, and migrates assets between backends', async () => {
    const baseProvider = createMemorySyncProvider(true);
    const syncFiles = baseProvider.files;
    const writePaths: string[] = [];
    const readPaths: string[] = [];
    const trackingProvider: SyncProvider = {
      ...baseProvider,
      async readSyncFile(p) {
        readPaths.push(p);
        return baseProvider.readSyncFile(p);
      },
      async writeSyncFile(p, d, ct) {
        writePaths.push(p);
        return baseProvider.writeSyncFile(p, d, ct);
      },
    };

    const fontFile = new File([new Uint8Array([1, 2, 3, 4])], 'CustomSerif.woff2', {
      type: 'font/woff2',
    });
    const importedFont = await importCustomFontFile(fontFile);

    // Put an >10MB local background directly (kept locally, excluded from sync)
    await putCustomAsset({
      id: 'bg-Huge.png',
      kind: 'background',
      name: 'Huge',
      fileName: 'Huge.png',
      mimeType: 'image/png',
      blob: new Blob([new Uint8Array(16)]),
      size: 11 * 1024 * 1024,
      sha256: 'huge-sha',
      addedAt: 2_000,
      updatedAt: 2_000,
    });

    // Put a remote background ready for download
    const remoteBgBytes = new Uint8Array([9, 8, 7, 6]);
    const remoteBgSha = await nodeCompute.sha256Hex(remoteBgBytes);
    const remoteManifest: { entries: SyncedAssetManifestEntry[] } = {
      entries: [
        {
          id: 'bg-CloudPaper.webp',
          kind: 'background',
          name: 'CloudPaper',
          mimeType: 'image/webp',
          size: remoteBgBytes.byteLength,
          sha256: remoteBgSha,
          updatedAt: Date.now() + 10_000,
        },
      ],
    };
    syncFiles.set(ASSETS_MANIFEST_PATH, new TextEncoder().encode(JSON.stringify(remoteManifest)));
    syncFiles.set('assets/bg-CloudPaper.webp', remoteBgBytes);

    const firstRes = await syncCustomAssetsWithProvider(trackingProvider, 'merge');
    expect(firstRes.uploaded).toBe(1);
    expect(firstRes.downloaded).toBe(1);
    expect(firstRes.skippedOversizedIds).toEqual(['bg-Huge.png']);
    expect(syncFiles.has(`assets/${importedFont.id}`)).toBe(true);
    expect(syncFiles.has('assets/bg-Huge.png')).toBe(false);
    expect((await getCustomAsset('bg-CloudPaper.webp'))?.name).toBe('CloudPaper');

    // Second sync immediately skips binary upload/download and doesn't rewrite unchanged manifest
    readPaths.length = 0;
    writePaths.length = 0;
    const secondRes = await syncCustomAssetsWithProvider(trackingProvider, 'merge');
    expect(secondRes.uploaded).toBe(0);
    expect(secondRes.downloaded).toBe(0);
    expect(readPaths).toEqual([ASSETS_MANIFEST_PATH]);
    expect(writePaths).toEqual([]);

    // 3. Delete locally -> tombstone propagates and deletes remote assets/<id> cleanly
    await deleteCustomAsset(importedFont.id);
    expect(await getCustomAsset(importedFont.id)).toBeUndefined();
    expect((await getCustomAssetRaw(importedFont.id))?.deleted).toBe(true);
    const delRes = await syncCustomAssetsWithProvider(trackingProvider, 'merge');
    expect(delRes.deletedRemotely).toBe(1);
    expect(syncFiles.has(`assets/${importedFont.id}`)).toBe(false);

    // 4. Single failing asset download preserves progress/settings sync inside CloudSyncEngine
    const book = makeBook({ pathHash: 'asset-err-book', title: 'Resilient Book' });
    await putBookMetadata(book);
    await putBookState({ pathHash: book.pathHash, updatedAt: 4_000, percent: 50 });
    syncFiles.set(
      ASSETS_MANIFEST_PATH,
      new TextEncoder().encode(
        JSON.stringify({
          entries: [
            {
              id: 'font-Broken.woff2',
              kind: 'font',
              name: 'BrokenFont',
              mimeType: 'font/woff2',
              size: 120,
              sha256: 'sha-broken',
              updatedAt: Date.now() + 50_000,
            },
          ],
        })
      )
    );
    // Notice 'assets/font-Broken.woff2' intentionally missing -> fails cleanly without breaking sync
    const engine = new CloudSyncEngine({
      getSyncProvider: () => ({ ...trackingProvider, sourceId: 'webdav:main' }),
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      isOnline: () => true,
      now: () => 20_000,
    });
    await engine.markBookStateDirty(book.pathHash);
    const cycleRes = await engine.syncNow({ forcePull: true });
    expect(cycleRes.outcome).toBe('synced');
    expect(cycleRes.syncedBooks).toBe(1);
    expect(cycleRes.assetWarning).toContain('BrokenFont');
    expect(syncFiles.has(PROGRESS_INDEX_PATH)).toBe(true);

    // 5. Switching to a new Sync Backend with 'upload-local' carries active local assets over
    const targetBase = withCreateOnlyHistory();
    const targetFiles = targetBase.files;
    const targetProvider: SyncProvider & { sourceId: string } = {
      ...targetBase,
      sourceId: 'dropbox:new-target',
    };
    const switchRes = await engine.switchSyncBackend(targetProvider, 'upload-local', {
      backendId: 'dropbox:new-target',
    });
    expect(switchRes.outcome).toBe('synced');
    expect(targetFiles.has(ASSETS_MANIFEST_PATH)).toBe(true);
    expect(targetFiles.has('assets/bg-CloudPaper.webp')).toBe(true);
    expect(targetFiles.has('assets/bg-Huge.png')).toBe(false);
    expect((await listCustomAssets('background')).map((b) => b.id)).toContain('bg-CloudPaper.webp');
  });
});
