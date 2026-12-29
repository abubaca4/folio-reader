import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  book,
  notFound,
  noContent,
  folder,
  unauthorized,
  UPLOAD_URL,
  CHUNK_SIZE,
  setup,
  urlPaths,
} from './tests/providerSetup';

afterEach(() => vi.restoreAllMocks());

describe('OneDriveProvider book writes', () => {
  it.each([undefined, 'drive'] as const)(
    'rejects book mutations without write consent (booksRoot: %s)',
    async (booksRoot) => {
      const { provider, options, fetchFn } = setup([], '', undefined, booksRoot);
      const file = new File(['text'], 'book.epub');
      for (const operation of [
        provider.createFolder('', 'Folder'),
        provider.uploadFile('', file),
        provider.renameEntry('book.epub', 'new.epub', false),
        provider.deleteEntry('book.epub', false),
      ]) {
        await expect(operation).rejects.toMatchObject({ code: 'MISSING_PERMISSIONS' });
      }
      expect(options.getAccessToken).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    }
  );

  it('creates a folder, renames a file, and deletes a folder under the configured source', async () => {
    const { provider, urls, init } = setup(
      [
        folder('library'),
        folder('scifi'),
        folder('new'),
        folder('library'),
        folder('scifi'),
        Response.json(book),
        Response.json(book),
        folder('library'),
        folder('scifi'),
        noContent(),
      ],
      '/My Library/',
      true
    );
    expect(provider.canWrite).toBe(true);
    await provider.createFolder('Sci Fi', 'Новая #');
    await provider.renameEntry(`Sci Fi/${book.name}`, 'New Name.epub', false);
    await provider.deleteEntry('Sci Fi', true);
    expect(urlPaths(urls())).toEqual([
      '/root:/My%20Library',
      '/items/library:/Sci%20Fi',
      '/items/scifi/children',
      '/root:/My%20Library',
      '/items/library:/Sci%20Fi',
      '/items/scifi:/A%20%23%25.epub',
      '/items/book-id',
      '/root:/My%20Library',
      '/items/library:/Sci%20Fi',
      '/items/scifi',
    ]);
    expect(init(2)?.method).toBe('POST');
    expect(JSON.parse(String(init(2)?.body))).toEqual({
      name: 'Новая #',
      folder: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    });
    expect(init(6)).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ name: 'New Name.epub' }),
    });
    expect(init(9)?.method).toBe('DELETE');
  });

  it('rejects root mutations, traversal, and multi-segment names without fetching', async () => {
    const { provider, fetchFn } = setup([], 'Library', true);
    await expect(provider.deleteEntry('/', true)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(
      provider.renameEntry('Nested/../book.epub', 'new.epub', false)
    ).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(provider.createFolder('../Other', 'Folder')).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    await expect(provider.createFolder('', 'Nested/Folder')).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    await expect(provider.renameEntry('book.epub', 'Nested\\Folder', false)).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects shortcut ancestors and targets, and mismatched entry types', async () => {
    const shortcut = () => Response.json({ id: 'shortcut', folder: {}, remoteItem: {} });
    const { provider, urls } = setup(
      [
        folder('library'),
        shortcut(),
        folder('library'),
        shortcut(),
        folder('library'),
        folder('other'),
      ],
      'Library',
      true
    );
    await expect(provider.createFolder('Shortcut/Nested', 'New')).rejects.toMatchObject({
      code: 'NOT_FOLDER',
    });
    await expect(provider.deleteEntry('Shortcut', true)).rejects.toMatchObject({
      code: 'NOT_FOLDER',
    });
    await expect(provider.renameEntry('Other', 'new.epub', false)).rejects.toMatchObject({
      code: 'NOT_FILE',
    });
    expect(urlPaths(urls())).toEqual([
      '/root:/Library',
      '/items/library:/Shortcut',
      '/root:/Library',
      '/items/library:/Shortcut',
      '/root:/Library',
      '/items/library:/Other',
    ]);
  });

  it('creates or replaces a small file with a direct PUT and reports completion', async () => {
    const file = new File(['test'], book.name, { type: 'application/epub+zip' });
    const progress = vi.fn();
    const { provider, urls, init } = setup(
      [
        Response.json(book, { status: 201 }),
        new Response(null, { status: 409 }),
        Response.json(book),
        Response.json(book),
      ],
      '',
      true
    );
    await provider.uploadFile('', file, progress);
    await provider.uploadFile('', file, progress);
    // Create-first PUT (no existence probe); the 409 on the second upload
    // resolves the existing item and retries as a replace PUT by ID.
    expect(urlPaths(urls())).toEqual([
      '/root:/A%20%23%25.epub:/content',
      '/root:/A%20%23%25.epub:/content',
      '/root:/A%20%23%25.epub',
      '/items/book-id/content',
    ]);
    expect(new URL(urls()[0]!).searchParams.get('@microsoft.graph.conflictBehavior')).toBe('fail');
    expect(new URL(urls()[1]!).searchParams.get('@microsoft.graph.conflictBehavior')).toBe('fail');
    for (const index of [0, 1, 3]) {
      expect(init(index)).toMatchObject({ method: 'PUT', body: file });
      expect(new Headers(init(index)?.headers).get('Content-Type')).toBe('application/epub+zip');
    }
    expect(progress.mock.calls).toEqual([
      [4, 4],
      [4, 4],
    ]);
  });

  it('uploads a 16 MiB file with a single PUT under the default 250 MB limit', async () => {
    const size = 16 * 1024 * 1024;
    const file = new File([new Uint8Array(size)], book.name, { type: 'application/epub+zip' });
    const progress = vi.fn();
    const { provider, urls, init } = setup([Response.json(book, { status: 201 })], '', true);
    await provider.uploadFile('', file, progress);
    expect(urlPaths(urls())).toEqual(['/root:/A%20%23%25.epub:/content']);
    expect(init(0)).toMatchObject({ method: 'PUT', body: file });
    expect(progress.mock.calls).toEqual([[size, size]]);
  });

  it('uses aligned Blob slices and no Graph credentials on the signed upload URL', async () => {
    const file = new File([new Uint8Array(CHUNK_SIZE + 3)], book.name, {
      type: 'application/epub+zip',
    });
    const progress = vi.fn();
    const { provider, options, urls, init } = setup(
      [
        folder('library'),
        Response.json(book, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 202 }),
        Response.json(book, { status: 201 }),
      ],
      'Library',
      true,
      undefined,
      CHUNK_SIZE
    );
    const { signal } = new AbortController();
    await provider.uploadFile('', file, progress, signal);
    // The file is created empty via children POST, then the session opens by item ID:
    expect(urlPaths(urls())).toEqual([
      '/root:/Library',
      '/items/library/children',
      '/items/book-id/createUploadSession',
      '/upload',
      '/upload',
    ]);
    expect(init(1)).toMatchObject({ method: 'POST', signal });
    expect(JSON.parse(String(init(1)?.body))).toEqual({
      name: file.name,
      file: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    });
    expect(init(2)).toMatchObject({ method: 'POST', signal });
    expect(JSON.parse(String(init(2)?.body))).toEqual({
      item: { '@microsoft.graph.conflictBehavior': 'replace' },
    });
    expect(new Headers(init(2)?.headers).get('Authorization')).toBe('Bearer graph-token');
    expect(urls().slice(3)).toEqual([UPLOAD_URL, UPLOAD_URL]);
    const chunks = [3, 4].map((i) => init(i)?.body);
    expect(chunks).toMatchObject([
      { size: CHUNK_SIZE, type: '' },
      { size: 3, type: '' },
    ]);
    expect([3, 4].map((i) => new Headers(init(i)?.headers).get('Content-Range'))).toEqual([
      `bytes 0-${CHUNK_SIZE - 1}/${file.size}`,
      `bytes ${CHUNK_SIZE}-${file.size - 1}/${file.size}`,
    ]);
    for (const i of [3, 4]) {
      expect(init(i)).toMatchObject({
        method: 'PUT',
        signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      const headers = new Headers(init(i)?.headers);
      expect(headers.has('Authorization')).toBe(false);
      expect(headers.has('Content-Length')).toBe(false);
    }
    expect(options.getAccessToken.mock.calls).toEqual([[], [], []]);
    expect(progress.mock.calls).toEqual([
      [CHUNK_SIZE, file.size],
      [file.size, file.size],
    ]);
  });

  it('refreshes and replays the Graph session POST, but does not refresh after a signed upload 401', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([new Uint8Array(CHUNK_SIZE + 1)], book.name);
    const { provider, options, urls, init } = setup(
      [
        unauthorized(),
        Response.json(book, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        unauthorized(),
        noContent(),
      ],
      '',
      true,
      undefined,
      CHUNK_SIZE
    );
    await expect(provider.uploadFile('', file)).rejects.toMatchObject({
      status: 401,
      rawDetail: undefined,
    });
    expect(options.getAccessToken.mock.calls).toEqual([[], [true], []]);
    expect(urlPaths(urls())).toEqual([
      '/root/children',
      '/root/children',
      '/items/book-id/createUploadSession',
      '/upload',
      '/upload',
    ]);
    expect(init(1)?.body).toBe(init(0)?.body);
    expect(JSON.parse(String(init(2)?.body))).toEqual({
      item: { '@microsoft.graph.conflictBehavior': 'replace' },
    });
    expect(new Headers(init(1)?.headers).get('Authorization')).toBe('Bearer refreshed-token');
    expect(init(4)?.method).toBe('DELETE');
    expect(warn).toHaveBeenLastCalledWith('[OneDrive] Signed request failed', {
      operation: 'upload fragment',
      status: 401,
    });
  });

  it('aborts between slices and cancels an incomplete session without the aborted signal', async () => {
    const file = new File([new Uint8Array(CHUNK_SIZE + 1)], book.name);
    const controller = new AbortController();
    const { provider, urls, init } = setup(
      [
        Response.json(book, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 202 }),
        noContent(),
      ],
      '',
      true,
      undefined,
      CHUNK_SIZE
    );
    await expect(
      provider.uploadFile('', file, () => controller.abort(), controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(urlPaths(urls())).toEqual([
      '/root/children',
      '/items/book-id/createUploadSession',
      '/upload',
      '/upload',
    ]);
    expect(init(3)?.method).toBe('DELETE');
    expect(init(3)?.signal).toBeUndefined();
    expect(new Headers(init(3)?.headers).has('Authorization')).toBe(false);
  });

  it('conditionally cleans up only the confirmed placeholder after a cancelled upload', async () => {
    const eTag = '"{new-placeholder},1"';
    const file = new File([new Uint8Array(CHUNK_SIZE + 1)], book.name);
    const controller = new AbortController();
    const { provider, urls, init } = setup(
      [
        Response.json({ ...book, size: 0, eTag }, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 202 }),
        noContent(),
        new Response(null, { status: 412 }),
      ],
      '',
      true,
      undefined,
      CHUNK_SIZE
    );
    await expect(
      provider.uploadFile('', file, () => controller.abort(), controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() =>
      expect(urlPaths(urls())).toEqual([
        '/root/children',
        '/items/book-id/createUploadSession',
        '/upload',
        '/upload',
        '/items/book-id',
      ])
    );
    expect(init(4)).toMatchObject({ method: 'DELETE' });
    expect(init(4)?.signal).toBeUndefined();
    expect(new Headers(init(4)?.headers).get('If-Match')).toBe(eTag);
  });

  it('resyncs through nextExpectedRanges and retries a fragment after a 500', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([new Uint8Array(CHUNK_SIZE + 3)], book.name, {
      type: 'application/epub+zip',
    });
    const progress = vi.fn();
    const { provider, options, urls, init } = setup(
      [
        Response.json(book, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 500 }),
        Response.json({ nextExpectedRanges: ['0-'] }),
        new Response(null, { status: 202 }),
        Response.json(book, { status: 201 }),
      ],
      '',
      true,
      undefined,
      CHUNK_SIZE
    );
    await provider.uploadFile('', file, progress);
    expect(urlPaths(urls())).toEqual([
      '/root/children',
      '/items/book-id/createUploadSession',
      '/upload',
      '/upload',
      '/upload',
      '/upload',
    ]);
    expect(init(2)?.method).toBe('PUT');
    expect(init(3)).toMatchObject({ method: 'GET', credentials: 'omit' });
    expect(new Headers(init(3)?.headers).has('Authorization')).toBe(false);
    expect([2, 4, 5].map((i) => new Headers(init(i)?.headers).get('Content-Range'))).toEqual([
      `bytes 0-${CHUNK_SIZE - 1}/${file.size}`,
      `bytes 0-${CHUNK_SIZE - 1}/${file.size}`,
      `bytes ${CHUNK_SIZE}-${file.size - 1}/${file.size}`,
    ]);
    expect(options.getAccessToken.mock.calls).toEqual([[], []]);
    expect(progress.mock.calls).toEqual([
      [CHUNK_SIZE, file.size],
      [file.size, file.size],
    ]);
  });

  async function uploadWithExpiringSession(file: File, firstFragmentStatus: number) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider, urls, init } = setup(
      [
        Response.json(book, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: firstFragmentStatus }),
        notFound(),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 202 }),
        Response.json(book, { status: 201 }),
      ],
      '',
      true,
      undefined,
      CHUNK_SIZE
    );
    await provider.uploadFile('', file);
    expect(urlPaths(urls())).toEqual([
      '/root/children',
      '/items/book-id/createUploadSession',
      '/upload',
      '/upload',
      '/items/book-id/createUploadSession',
      '/upload',
      '/upload',
    ]);
    return init;
  }

  it('recreates an expired upload session (status 404) and restarts from byte 0', async () => {
    const file = new File([new Uint8Array(CHUNK_SIZE + 3)], book.name, {
      type: 'application/epub+zip',
    });
    const init = await uploadWithExpiringSession(file, 503);
    expect(init(1)?.method).toBe('POST');
    expect(init(4)?.method).toBe('POST');
    expect(new Headers(init(5)?.headers).get('Content-Range')).toBe(
      `bytes 0-${CHUNK_SIZE - 1}/${file.size}`
    );
  });

  it('recreates a session when a fragment PUT returns 404 after an accepted fragment', async () => {
    const file = new File([new Uint8Array(CHUNK_SIZE + 3)], book.name);
    const init = await uploadWithExpiringSession(file, 202);
    expect(init(3)?.method).toBe('PUT');
    expect(new Headers(init(3)?.headers).get('Content-Range')).toBe(
      `bytes ${CHUNK_SIZE}-${file.size - 1}/${file.size}`
    );
    expect(new Headers(init(5)?.headers).get('Content-Range')).toBe(
      `bytes 0-${CHUNK_SIZE - 1}/${file.size}`
    );
  });

  it('bounds session recreations if every fragment PUT reports expiry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([new Uint8Array(CHUNK_SIZE + 1)], book.name);
    const session = () => Response.json({ uploadUrl: UPLOAD_URL });
    const { provider, urls, init } = setup(
      [
        Response.json(book, { status: 201 }),
        session(),
        notFound(),
        session(),
        notFound(),
        session(),
        notFound(),
        new Response(null, { status: 204 }),
      ],
      '',
      true,
      undefined,
      CHUNK_SIZE
    );
    await expect(provider.uploadFile('', file)).rejects.toMatchObject({ status: 404 });
    expect(urlPaths(urls()).filter((path) => path.endsWith('/createUploadSession'))).toHaveLength(
      3
    );
    expect(init(7)?.method).toBe('DELETE');
  });

  it('falls back to a replace session when create-first conflicts with an existing file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([new Uint8Array(CHUNK_SIZE + 1)], book.name, {
      type: 'application/epub+zip',
    });
    const progress = vi.fn();
    const { provider, urls, init } = setup(
      [
        new Response(null, { status: 409 }),
        Response.json(book),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 202 }),
        Response.json(book, { status: 201 }),
      ],
      '',
      true,
      undefined,
      CHUNK_SIZE
    );
    await provider.uploadFile('', file, progress);
    expect(urlPaths(urls())).toEqual([
      '/root/children',
      '/root:/A%20%23%25.epub',
      '/items/book-id/createUploadSession',
      '/upload',
      '/upload',
    ]);
    expect(JSON.parse(String(init(2)?.body))).toEqual({
      item: { '@microsoft.graph.conflictBehavior': 'replace' },
    });
    expect(progress.mock.calls).toEqual([
      [CHUNK_SIZE, file.size],
      [file.size, file.size],
    ]);
  });
});
