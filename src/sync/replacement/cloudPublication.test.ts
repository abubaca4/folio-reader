import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as parserClient from '@/parsers/import/client';
import { forgetPdfPassword, recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
import { getPlatform, setPlatformFileStore } from '@/platform';
import {
  clearFolioDBDataForTests,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  listBooks,
  putBookMetadata,
  putBookState,
  resetFolioDBForTests,
} from '@/storage';
import { handleUploadedCloudBookFile, openOrCacheCloudBook } from '../cloudBookLoader';
import { createMemoryFileStore, remoteFixture, valid } from './cloudFixture';

describe('cloud edition publication', () => {
  beforeEach(async () => {
    setPlatformFileStore(createMemoryFileStore());
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  afterEach(async () => {
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  it('discards a first open when the managed account changes during transfer', async () => {
    let account = 'reader';
    const remote = remoteFixture('Novel.fb2', { getAccountLabel: () => account });
    const file = remote.replace(valid);
    remote.provider.downloadFileStream = async () => {
      account = 'other';
      return file.stream();
    };
    await expect(remote.open()).rejects.toMatchObject({ name: 'AbortError' });
    expect(await listBooks()).toEqual([]);
    expect(await getPlatform().fileStore.listKeys()).toEqual([]);
    expect(await getPersistedProgressIndex()).toEqual([]);
  });

  it('retains the original account for uploaded bytes after a provider session changes', async () => {
    const account = 'other';
    const remote = remoteFixture('Novel.fb2', { getAccountLabel: () => account });
    await remote.open();
    const before = await listBooks();
    const file = remote.replace(valid.replace('Readable paragraph', 'Old account upload'));
    await expect(
      handleUploadedCloudBookFile({
        sourceProvider: remote.provider,
        entry: remote.entry(),
        file,
        validateSource: () => remote.provider.getAccountLabel?.() === 'reader',
      })
    ).resolves.toEqual({ updatedHistoryOrCache: false, cachedThumbnail: false });
    expect(await listBooks()).toEqual(before);
  });

  it('can reopen an unidentified managed session in the same provider instance', async () => {
    const remote = remoteFixture('Novel.fb2', { getAccountLabel: () => undefined });
    await expect(remote.open()).resolves.toMatchObject({ kind: 'book', fromCache: false });
    await expect(remote.open()).resolves.toMatchObject({ kind: 'book', fromCache: true });
  });

  it('opens an authenticated account’s cache after its credentials stop working', async () => {
    const remote = remoteFixture();
    await remote.open();
    remote.replace(valid.replace('Readable paragraph', 'New listing'));
    remote.provider.isAuthenticated = async () => false;
    const download = vi.spyOn(remote.provider, 'downloadFileStream');
    await expect(remote.open()).resolves.toMatchObject({
      fromCache: true,
      metadata: { remoteEtag: '1' },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('rejects a replacement when a reading edit arrives during the transfer', async () => {
    const remote = remoteFixture();
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');
    const { pathHash, opfsKey } = first.metadata;
    await putBookState({ pathHash, percent: 40, updatedAt: 555 });
    const edited = { updatedAt: 800, percent: 70, pathHash };
    const file = remote.replace(valid.replace('Readable paragraph', 'New text'));
    remote.provider.downloadFileStream = async () => {
      await putBookState(edited);
      return file.stream();
    };
    await expect(remote.open()).rejects.toMatchObject({ name: 'AbortError' });
    expect(await getBookState(pathHash)).toEqual(edited);
    expect(await getBookMetadata(pathHash)).toMatchObject({ opfsKey });
    expect(await getPlatform().fileStore.listKeys()).toEqual([opfsKey]);
  });

  it('returns the live edition after a delayed cached metadata probe', async () => {
    const remote = remoteFixture();
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');
    const entry = remote.entry();
    remote.provider.getFileMeta = async () => {
      await putBookMetadata({ ...first.metadata, cacheGeneration: 'winner', title: 'New title' });
      return entry;
    };
    await expect(
      openOrCacheCloudBook({
        sourceProvider: remote.provider,
        entry,
        checkRemoteUpdate: true,
      })
    ).resolves.toMatchObject({
      fromCache: true,
      metadata: { cacheGeneration: 'winner', title: 'New title' },
    });
  });

  it('remembers only the password from a published PDF edition', async () => {
    const remote = remoteFixture();
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');
    const pdf = { ...first.metadata, format: 'pdf' as const };
    const { pathHash } = pdf;
    await putBookMetadata(pdf);
    rememberPdfPassword(pathHash, 'previous');
    let conflict = true;
    let stageHash = '';
    const parser = vi
      .spyOn(parserClient, 'importBookFromOpfsFile')
      .mockImplementation(async (request) => {
        expect(request.pdfPassword).toBe('previous');
        stageHash = request.stageHash!;
        rememberPdfPassword(stageHash, 'new edition');
        if (conflict) await putBookState({ pathHash, updatedAt: 100, percent: 50 });
        return {
          kind: 'book',
          metadata: { ...pdf, pathHash: stageHash, opfsKey: request.opfsKey },
        };
      });
    try {
      remote.replace('new PDF data');
      await expect(remote.open()).rejects.toMatchObject({ name: 'AbortError' });
      expect(recallPdfPassword(pathHash)).toBe('previous');
      expect(recallPdfPassword(stageHash)).toBeUndefined();
      conflict = false;
      await expect(remote.open()).resolves.toMatchObject({ updatedFromCloud: true });
      expect(recallPdfPassword(pathHash)).toBe('new edition');
      expect(recallPdfPassword(stageHash)).toBeUndefined();
    } finally {
      forgetPdfPassword(pathHash);
      parser.mockRestore();
    }
  });
});
