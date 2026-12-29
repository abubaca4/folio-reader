import 'fake-indexeddb/auto';
import '@/components/parserPrompts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import {
  clearFolioDBDataForTests,
  getAllCoverThumbnails,
  resetFolioDBForTests,
  subscribeCoverThumbnailsUpdated,
} from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';
import { buildCloudSourcePathKey, handleUploadedCloudBookFile } from '../cloudBookLoader';

function mockThumbnailCanvas() {
  const origCreateImageBitmap = globalThis.createImageBitmap;
  const origCreateElement = document.createElement.bind(document);
  const origOffscreenCanvas = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;

  (globalThis as { createImageBitmap: unknown }).createImageBitmap = async () => ({
    width: 240,
    height: 360,
    close: () => {},
  });
  (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = undefined;
  document.createElement = ((tag: string) => {
    if (tag === 'canvas') {
      return {
        width: 0,
        height: 0,
        getContext: () => ({
          fillStyle: '',
          fillRect: () => {},
          drawImage: () => {},
        }),
        toBlob: (cb: (b: Blob | null) => void, mime = 'image/webp') => {
          cb(new Blob([new Uint8Array([82, 73, 70, 70])], { type: mime }));
        },
      } as unknown as HTMLCanvasElement;
    }
    return origCreateElement(tag);
  }) as typeof document.createElement;

  return () => {
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateImageBitmap;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreenCanvas;
    document.createElement = origCreateElement;
  };
}

async function uploadIllustratedBook(
  sourceProvider: BookSourceProvider,
  file: File,
  version: number
) {
  return handleUploadedCloudBookFile({
    sourceProvider,
    entry: {
      id: 'Books/Illustrated.fb2',
      name: 'Illustrated.fb2',
      relativePath: 'Books/Illustrated.fb2',
      isFolder: false,
      size: file.size,
      mtime: file.lastModified,
      eTag: `etag-cover-${version}`,
    },
    file,
    progressIndex: [],
  });
}

describe('cloud upload cover thumbnails', () => {
  beforeEach(async () => {
    setPlatformFileStore(createMemoryFileStore());
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  afterEach(async () => {
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  it('handleUploadedCloudBookFile extracts and caches lossy cover thumbnail on brand-new upload', async () => {
    const restoreCanvas = mockThumbnailCanvas();

    try {
      const provider: BookSourceProvider = {
        sourceId: 'webdav:nas',
        providerType: 'webdav',
        displayName: 'Home NAS',
        canWrite: true,
        isAuthenticated: async () => true,
        authenticate: async () => {},
        logout: async () => {},
        listDirectory: async () => [],
        getFileMeta: async () => null,
        downloadFileStream: async () => new ReadableStream(),
      };

      const fb2WithCover = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <author><first-name>Cover</first-name><last-name>Author</last-name></author>
      <book-title>Illustrated Book</book-title>
      <coverpage><image l:href="#cover.png"/></coverpage>
    </title-info>
  </description>
  <body><section><title><p>One</p></title><p>Hello</p></section></body>
  <binary id="cover.png" content-type="image/png">iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==</binary>
</FictionBook>`;

      const file = new File([new TextEncoder().encode(fb2WithCover)], 'Illustrated.fb2', {
        type: 'text/xml',
        lastModified: 20_000,
      });

      const res = await uploadIllustratedBook(provider, file, 1);

      expect(res.updatedHistoryOrCache).toBe(false);
      expect(res.cachedThumbnail).toBe(true);

      const expectedSourceKey = buildCloudSourcePathKey('webdav:nas', 'Books/Illustrated.fb2');
      const allThumbs = await getAllCoverThumbnails();
      const matchedThumb = allThumbs.find((t) => t.sourcePathKey === expectedSourceKey);
      expect(matchedThumb).toBeDefined();
      expect(['image/webp', 'image/jpeg']).toContain(matchedThumb?.mimeType);
      expect(matchedThumb?.blob?.size).toBeGreaterThan(0);

      // Overwrite brand-new upload with a different cover -> replaces old sourcePathKey thumbnail cleanly (no orphan left behind)
      let updateNotifications = 0;
      const unsub = subscribeCoverThumbnailsUpdated(() => {
        updateNotifications += 1;
      });
      try {
        const fb2CoverV2 = fb2WithCover
          .replace('<p>Hello</p>', '<p>Hello Edition Two</p>')
          .replace(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACcSAv9hG/3RAAAAAElFTkSuQmCC'
          );
        const fileV2 = new File([new TextEncoder().encode(fb2CoverV2)], 'Illustrated.fb2', {
          type: 'text/xml',
          lastModified: 25_000,
        });
        await uploadIllustratedBook(provider, fileV2, 2);

        const v2Thumbs = (await getAllCoverThumbnails()).filter(
          (t) => t.sourcePathKey === expectedSourceKey
        );
        expect(v2Thumbs).toHaveLength(1);
        expect(v2Thumbs[0]?.bookId).not.toBe(matchedThumb?.bookId);
        expect(updateNotifications).toBeGreaterThanOrEqual(1);

        // Overwrite with an edition that has NO cover -> deletes stale thumbnail and notifies listeners
        const notifBeforeDelete = updateNotifications;
        const fb2NoCover = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <author><first-name>Cover</first-name><last-name>Author</last-name></author>
      <book-title>Illustrated Book</book-title>
    </title-info>
  </description>
  <body><section><title><p>One</p></title><p>No cover anymore</p></section></body>
</FictionBook>`;
        const fileV3 = new File([new TextEncoder().encode(fb2NoCover)], 'Illustrated.fb2', {
          type: 'text/xml',
          lastModified: 30_000,
        });
        await uploadIllustratedBook(provider, fileV3, 3);

        expect(
          (await getAllCoverThumbnails()).filter((t) => t.sourcePathKey === expectedSourceKey)
        ).toHaveLength(0);
        expect(updateNotifications).toBeGreaterThan(notifBeforeDelete);
      } finally {
        unsub();
      }
    } finally {
      restoreCanvas();
    }
  });
});
