import { afterEach, describe, expect, it, vi } from 'vitest';
import { OneDriveProvider, type OneDriveProviderOptions } from './OneDriveProvider';

const DRIVE = 'https://graph.microsoft.com/v1.0/me/drive';
const SIGNED_URL = 'https://storage.example.test/download?token=signed';
const MODIFIED = '2026-01-02T03:04:05Z';
const book = {
  id: 'book-id',
  name: 'A #%.epub',
  file: {},
  size: 12,
  eTag: '"graph-tag"',
  lastModifiedDateTime: MODIFIED,
};
const appFolder = () => Response.json({ id: 'drive!app', folder: {} });
const notFound = () => new Response(null, { status: 404 });

const noContent = () => new Response(null, { status: 204 });
const folder = (id: string) => Response.json({ id, folder: {} });
const unauthorized = (code = 'InvalidAuthenticationToken') =>
  Response.json(
    {
      error: { code, message: `Private file ${book.name} at ${SIGNED_URL}` },
    },
    { status: 401 }
  );
const UPLOAD_URL = 'https://storage.example.test/upload?token=upload-secret';
const CHUNK_SIZE = 10 * 1024 * 1024;

afterEach(() => vi.restoreAllMocks());

function setup(
  responses: Response[],
  booksSubfolder = '',
  canWrite?: boolean,
  booksRoot?: OneDriveProviderOptions['booksRoot'],
  simpleUploadLimitBytes?: number
) {
  const fetchFn = vi.fn<typeof fetch>();
  for (const response of responses) fetchFn.mockResolvedValueOnce(response);
  fetchFn.mockRejectedValue(new Error('Unexpected request'));
  const options = {
    sourceId: 'onedrive:personal',
    displayName: 'Personal OneDrive',
    booksSubfolder,
    booksRoot,
    canWrite,
    simpleUploadLimitBytes,
    accountId: 'personal-id',
    getAccessToken: vi.fn(async (forceRefresh?: boolean) =>
      forceRefresh ? 'refreshed-token' : 'graph-token'
    ),
    isAuthenticated: vi.fn(async () => true),
    authenticate: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    fetchFn,
  };
  const provider = new OneDriveProvider(options);
  const urls = () => fetchFn.mock.calls.map(([url]) => String(url));
  const init = (i: number) => fetchFn.mock.calls[i]?.[1];
  return { provider, options, fetchFn, urls, init };
}

const urlPaths = (urls: string[]) =>
  urls.map((url) => new URL(url).pathname.replace('/v1.0/me/drive', ''));

describe('OneDriveProvider books', () => {
  it('delegates authentication and identifies a read-only source', async () => {
    const { provider, options } = setup([], '/Library//');
    expect(provider).toMatchObject({
      providerType: 'onedrive',
      canWrite: false,
      sourceId: options.sourceId,
      displayName: options.displayName,
    });
    expect(provider.getAccountLabel()).toBe('personal-id');
    expect(provider.getCatalogSourceIdentity()).toEqual({
      providerType: 'onedrive',
      accountIdOrUrl: 'personal-id',
      booksSubfolder: 'Library',
    });
    await expect(provider.isAuthenticated()).resolves.toBe(true);
    await provider.authenticate();
    await provider.logout();
    expect(options.authenticate).toHaveBeenCalledOnce();
    expect(options.logout).toHaveBeenCalledOnce();
  });

  it('lists the root and follows Graph pagination without rewriting the cursor', async () => {
    const nextLink = `${DRIVE}/root/children?$skiptoken=opaque%2B%3D`;
    const { provider, urls, init } = setup([
      Response.json({
        value: [{ id: 'folder-id', name: 'Books', folder: {} }],
        '@odata.nextLink': nextLink,
      }),
      Response.json({ value: [book] }),
    ]);
    await expect(provider.listDirectory('')).resolves.toMatchObject([
      { id: 'folder-id', relativePath: 'Books', isFolder: true },
      {
        id: 'book-id',
        relativePath: 'A #%.epub',
        isFolder: false,
        eTag: book.eTag,
        size: 12,
        mtime: Date.parse(MODIFIED),
      },
    ]);
    expect(urlPaths(urls())).toEqual(['/root/children', '/root/children']);
    expect(urls()[1]).toBe(nextLink);
    for (const i of [0, 1]) {
      expect(new Headers(init(i)?.headers).get('Authorization')).toBe('Bearer graph-token');
      expect(init(i)).toMatchObject({ redirect: 'error', cache: 'no-store' });
    }
  });

  it.each([
    'https://graph.microsoft.com.evil.test/children',
    'http://graph.microsoft.com/children',
    'https://graph.microsoft.com:444/children',
  ])('rejects an untrusted nextLink: %s', async (nextLink) => {
    const { provider, options, fetchFn } = setup([
      Response.json({ value: [], '@odata.nextLink': nextLink }),
    ]);
    await expect(provider.listDirectory('')).rejects.toThrow('Unexpected OneDrive Graph URL');
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(options.getAccessToken).toHaveBeenCalledOnce();
  });

  it('encodes each segment and keeps listing and metadata paths relative to the configured source', async () => {
    const { provider, urls } = setup(
      [Response.json({ value: [book] }), Response.json(book), notFound(), notFound()],
      'My Books/Книги'
    );
    const relativePath = 'Sci Fi/A #%.epub';
    await expect(provider.listDirectory('/Sci Fi//')).resolves.toMatchObject([{ relativePath }]);
    await expect(provider.getFileMeta(relativePath)).resolves.toMatchObject({
      relativePath,
      eTag: book.eTag,
    });
    await expect(provider.getFileMeta('missing.epub')).resolves.toBeNull();
    await expect(provider.listDirectory('missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    expect(urlPaths(urls()).slice(0, 2)).toEqual([
      '/root:/My%20Books/%D0%9A%D0%BD%D0%B8%D0%B3%D0%B8/Sci%20Fi:/children',
      '/root:/My%20Books/%D0%9A%D0%BD%D0%B8%D0%B3%D0%B8/Sci%20Fi/A%20%23%25.epub',
    ]);
  });

  it('sends Range and AbortSignal to the signed URL but never sends Graph credentials', async () => {
    const payload = new Response('abc', {
      status: 206,
      headers: { 'Content-Range': 'bytes 3-5/12', ETag: 'storage-tag' },
    });
    const { provider, urls, init } = setup([
      Response.json({ ...book, '@microsoft.graph.downloadUrl': SIGNED_URL }),
      payload,
    ]);
    const signal = new AbortController().signal;
    const result = await provider.downloadFileRange(book.name, {
      startByte: 3,
      endByte: 5,
      signal,
    });
    expect(result).toMatchObject({
      status: 206,
      contentRangeStart: 3,
      contentRangeEnd: 5,
      totalSize: 12,
      eTag: book.eTag,
      lastModified: Date.parse(MODIFIED),
    });
    expect(result.stream).toBe(payload.body);
    expect(await new Response(result.stream).text()).toBe('abc');
    expect(urls()[0]).toContain('@microsoft.graph.downloadUrl');
    expect(urls()[1]).toBe(SIGNED_URL);
    expect(init(0)?.signal).toBe(signal);
    expect(init(1)?.signal).toBe(signal);
    expect(init(1)?.credentials).toBe('omit');
    const headers = new Headers(init(1)?.headers);
    expect(headers.get('Authorization')).toBeNull();
    expect(headers.get('Range')).toBe('bytes=3-5');
  });

  it('opens a listed book by resolving a missing download URL by item ID', async () => {
    const { provider, urls, init } = setup(
      [
        Response.json({ value: [book] }),
        Response.json(book),
        Response.json({ id: book.id, '@microsoft.graph.downloadUrl': SIGNED_URL }),
        new Response('abc', {
          status: 206,
          headers: { 'Content-Length': '3', ETag: 'storage-tag' },
        }),
      ],
      'Library'
    );
    const [entry] = await provider.listDirectory('');
    if (!entry) throw new Error('Expected a listed book');
    const { signal } = new AbortController();
    const result = await provider.downloadFileRange(entry.relativePath, {
      startByte: 3,
      endByte: 5,
      signal,
    });
    expect(result).toMatchObject({
      status: 206,
      totalSize: book.size,
      eTag: book.eTag,
      lastModified: Date.parse(MODIFIED),
    });
    expect(await new Response(result.stream).text()).toBe('abc');
    expect(urlPaths(urls())).toEqual([
      '/root:/Library:/children',
      '/root:/Library/A%20%23%25.epub',
      '/items/book-id',
      '/download',
    ]);
    expect(urls()[2]).toBe(`${DRIVE}/items/book-id?select=id,@microsoft.graph.downloadUrl`);
    expect(new Headers(init(2)?.headers).get('Authorization')).toBe('Bearer graph-token');
    expect(init(2)).toMatchObject({ signal, redirect: 'error' });
    expect(urls()[3]).toBe(SIGNED_URL);
    expect(init(3)).toMatchObject({ signal, credentials: 'omit' });
    expect(new Headers(init(3)?.headers).get('Authorization')).toBeNull();
    expect(new Headers(init(3)?.headers).get('Range')).toBe('bytes=3-5');
  });

  it('fails without a content redirect when Graph omits the download URL on both ID lookups', async () => {
    const { provider, urls } = setup([
      Response.json(book),
      Response.json({ id: book.id }),
      Response.json(book),
    ]);
    await expect(provider.downloadFileStream(book.name)).rejects.toThrow(
      'Invalid OneDrive download URL'
    );
    expect(urls().slice(1)).toEqual([
      `${DRIVE}/items/book-id?select=id,@microsoft.graph.downloadUrl`,
      `${DRIVE}/items/book-id`,
    ]);
  });

  it('handles ignored ranges, CORS-hidden Content-Range, and HTTP 416', async () => {
    const meta = () => Response.json({ ...book, '@microsoft.graph.downloadUrl': SIGNED_URL });
    const { provider, init } = setup([
      meta(),
      new Response('0123456789ab'),
      meta(),
      new Response('abc', { status: 206, headers: { 'Content-Length': '3' } }),
      meta(),
      new Response(null, { status: 416 }),
      meta(),
      new Response('0123456789ab'),
    ]);
    const range = { startByte: 9 };
    const full = await provider.downloadFileRange(book.name, range);
    expect(full).toMatchObject({ status: 200, totalSize: 12, contentRangeStart: undefined });
    expect(await new Response(full.stream).text()).toBe('0123456789ab');
    await expect(provider.downloadFileRange(book.name, range)).resolves.toMatchObject({
      status: 206,
      totalSize: 12,
    });
    await expect(provider.downloadFileRange(book.name, range)).rejects.toMatchObject({
      code: 'RANGE_NOT_SATISFIABLE',
      status: 416,
    });
    expect(await new Response(await provider.downloadFileStream(book.name)).text()).toBe(
      '0123456789ab'
    );
    expect(new Headers(init(7)?.headers).has('Range')).toBe(false);
  });

  it('does not request an insecure download URL', async () => {
    const { provider, fetchFn } = setup([
      Response.json({ ...book, '@microsoft.graph.downloadUrl': 'http://storage.example.test' }),
    ]);
    await expect(provider.downloadFileStream(book.name)).rejects.toThrow(
      'Invalid OneDrive download URL'
    );
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});

describe('OneDriveProvider diagnostics', () => {
  it('refreshes once after a Graph 401 and replays the same request with a new bearer token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider, options, urls, init } = setup([unauthorized(), Response.json(book)]);
    await expect(provider.getFileMeta(book.name)).resolves.toMatchObject({ id: book.id });
    expect(options.getAccessToken.mock.calls).toEqual([[], [true]]);
    expect(urls()).toEqual([urls()[0], urls()[0]]);
    expect(new Headers(init(0)?.headers).get('Authorization')).toBe('Bearer graph-token');
    expect(new Headers(init(1)?.headers).get('Authorization')).toBe('Bearer refreshed-token');
    expect(warn.mock.calls).toEqual([
      [
        '[OneDrive] Graph rejected token; retrying with forced refresh',
        { operation: 'get book metadata', status: 401, graphCode: 'InvalidAuthenticationToken' },
      ],
    ]);
  });

  it('does not retry a second 401 or expose a server-supplied code outside the allowlist', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider, options, fetchFn } = setup([
      unauthorized('privateFileName'),
      unauthorized('invalidAudience'),
    ]);
    await expect(provider.getFileMeta(book.name)).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
      status: 401,
      rawDetail: 'invalidAudience',
    });
    expect(options.getAccessToken.mock.calls).toEqual([[], [true]]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([, detail]) => detail)).toEqual([
      { operation: 'get book metadata', status: 401, graphCode: undefined },
      { operation: 'get book metadata', status: 401, graphCode: 'invalidAudience' },
    ]);
  });

  it('retains the Graph 401 when token refresh fails without exposing the auth error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider, options, fetchFn } = setup([unauthorized()]);
    options.getAccessToken
      .mockResolvedValueOnce('graph-token')
      .mockRejectedValueOnce(new Error(SIGNED_URL));
    await expect(provider.getFileMeta(book.name)).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
      status: 401,
      rawDetail: 'InvalidAuthenticationToken',
    });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenLastCalledWith('[OneDrive] Forced token refresh failed', {
      operation: 'get book metadata',
      status: 401,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SIGNED_URL);
  });

  it('diagnoses signed HTTP and network failures without exposing the URL or refreshing Graph', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const meta = () => Response.json({ ...book, '@microsoft.graph.downloadUrl': SIGNED_URL });
    const { provider, options, fetchFn } = setup([meta(), unauthorized(), meta()]);
    fetchFn.mockRejectedValue(new TypeError(`Fetch failed for ${SIGNED_URL}`));
    await expect(provider.downloadFileStream(book.name)).rejects.toMatchObject({
      status: 401,
      rawDetail: undefined,
    });
    await expect(provider.downloadFileStream(book.name)).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
    expect(options.getAccessToken.mock.calls).toEqual([[], []]);
    expect(warn.mock.calls).toEqual([
      ['[OneDrive] Signed request failed', { operation: 'download file', status: 401 }],
      ['[OneDrive] Request failed', { operation: 'download file', code: 'NETWORK_ERROR' }],
    ]);
  });
});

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
    expect([3, 4].map((i) => (init(i)?.body as Blob).size)).toEqual([CHUNK_SIZE, 3]);
    expect([3, 4].map((i) => (init(i)?.body as Blob).type)).toEqual(['', '']);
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

  it('recreates an expired upload session (status 404) and restarts from byte 0', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([new Uint8Array(CHUNK_SIZE + 3)], book.name, {
      type: 'application/epub+zip',
    });
    const { provider, urls, init } = setup(
      [
        Response.json(book, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 503 }),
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
    expect(init(1)?.method).toBe('POST');
    expect(init(4)?.method).toBe('POST');
    expect(new Headers(init(5)?.headers).get('Content-Range')).toBe(
      `bytes 0-${CHUNK_SIZE - 1}/${file.size}`
    );
  });

  it('recreates a session when a fragment PUT returns 404 after an accepted fragment', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([new Uint8Array(CHUNK_SIZE + 3)], book.name);
    const { provider, urls, init } = setup(
      [
        Response.json(book, { status: 201 }),
        Response.json({ uploadUrl: UPLOAD_URL }),
        new Response(null, { status: 202 }),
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

describe('OneDriveProvider app books', () => {
  it('provisions Books and configured nested folders, then lists only that tree', async () => {
    const nextLink = `${DRIVE}/items/fiction/children?$skiptoken=opaque%2B%3D`;
    const { provider, urls, init } = setup(
      [
        appFolder(),
        notFound(),
        folder('books'),
        notFound(),
        new Response(null, { status: 409 }),
        folder('library'),
        notFound(),
        folder('fiction'),
        Response.json({
          value: [{ id: 'shortcut', name: 'External', folder: {}, remoteItem: {} }],
          '@odata.nextLink': nextLink,
        }),
        Response.json({ value: [book] }),
      ],
      '/Library/Sci Fi/',
      false,
      'app'
    );
    expect(provider.canWrite).toBe(true);
    await expect(provider.listDirectory('')).resolves.toMatchObject([{ relativePath: book.name }]);
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/drive!app/children',
      '/items/books:/Library',
      '/items/books/children',
      '/items/books:/Library',
      '/items/library:/Sci%20Fi',
      '/items/library/children',
      '/items/fiction/children',
      '/items/fiction/children',
    ]);
    expect(urls().at(-1)).toBe(nextLink);
    for (const [index, name] of [
      [2, 'Books'],
      [4, 'Library'],
      [7, 'Sci Fi'],
    ] as const) {
      expect(init(index)?.method).toBe('POST');
      expect(JSON.parse(String(init(index)?.body))).toEqual({
        name,
        folder: {},
        '@microsoft.graph.conflictBehavior': 'fail',
      });
    }
  });

  it('treats a configured Books subfolder as the provisioned Books folder itself', async () => {
    const plain = setup(
      [appFolder(), folder('books'), Response.json({ value: [book] })],
      'Books',
      undefined,
      'app'
    );
    await expect(plain.provider.listDirectory('')).resolves.toMatchObject([
      { relativePath: book.name },
    ]);
    expect(plain.provider.getCatalogSourceIdentity().booksSubfolder).toBe('');
    expect(urlPaths(plain.urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books/children',
    ]);

    const nested = setup(
      [appFolder(), folder('books'), folder('fiction'), Response.json({ value: [] })],
      'books/Fiction',
      undefined,
      'app'
    );
    await expect(nested.provider.listDirectory('')).resolves.toEqual([]);
    expect(nested.provider.getCatalogSourceIdentity().booksSubfolder).toBe('Fiction');
    expect(urlPaths(nested.urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books:/Fiction',
      '/items/fiction/children',
    ]);
  });

  it('keeps metadata and signed downloads in Books while sync still reads directly from approot', async () => {
    const syncName = 'progress-index.json.gz';
    const { provider, urls, init } = setup(
      [
        appFolder(),
        folder('books'),
        notFound(),
        appFolder(),
        folder('books'),
        folder('fiction'),
        Response.json(book),
        appFolder(),
        folder('books'),
        folder('fiction'),
        Response.json(book),
        Response.json({ id: book.id, '@microsoft.graph.downloadUrl': SIGNED_URL }),
        new Response('abc', { status: 206 }),
        appFolder(),
        Response.json({ ...book, '@microsoft.graph.downloadUrl': SIGNED_URL }),
        new Response('sync'),
      ],
      '',
      undefined,
      'app'
    );
    await expect(provider.getFileMeta(syncName)).resolves.toBeNull();
    const path = `Fiction/${book.name}`;
    await expect(provider.getFileMeta(path)).resolves.toMatchObject({ relativePath: path });
    const { signal } = new AbortController();
    const result = await provider.downloadFileRange(path, { startByte: 0, endByte: 2, signal });
    await expect(new Response(result.stream).text()).resolves.toBe('abc');
    expect(init(12)?.signal).toBe(signal);
    expect(new Headers(init(12)?.headers).get('Range')).toBe('bytes=0-2');
    expect(new Headers(init(12)?.headers).has('Authorization')).toBe(false);
    await expect(provider.readSyncFile(syncName)).resolves.toEqual(
      new TextEncoder().encode('sync')
    );
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/Books',
      `/items/books:/${syncName}`,
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books:/Fiction',
      '/items/fiction:/A%20%23%25.epub',
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books:/Fiction',
      '/items/fiction:/A%20%23%25.epub',
      '/items/book-id',
      '/download',
      '/special/approot',
      `/items/drive!app:/${syncName}`,
      '/download',
    ]);
  });

  it.each(['/root/children', '/items/drive!app/children'])(
    'rejects a same-origin page outside Books: %s',
    async (nextPath) => {
      const { provider, urls } = setup(
        [
          appFolder(),
          folder('books'),
          Response.json({ value: [], '@odata.nextLink': `${DRIVE}${nextPath}` }),
        ],
        '',
        undefined,
        'app'
      );
      await expect(provider.listDirectory('')).rejects.toThrow('Unexpected OneDrive book page URL');
      expect(urlPaths(urls())).toEqual([
        '/special/approot',
        '/items/drive!app:/Books',
        '/items/books/children',
      ]);
    }
  );

  it('creates, uploads, renames and deletes only inside the configured app book tree', async () => {
    const root = () => [appFolder(), folder('books'), folder('library')];
    const { provider, urls, init } = setup(
      [
        ...root(),
        folder('fiction'),
        ...root(),
        folder('fiction'),
        Response.json(book),
        ...root(),
        folder('fiction'),
        Response.json(book),
        Response.json(book),
        ...root(),
        folder('fiction'),
        Response.json(book),
        noContent(),
      ],
      'Library',
      false,
      'app'
    );
    await provider.createFolder('', 'Fiction');
    await provider.uploadFile('Fiction', new File(['test'], book.name));
    await provider.renameEntry(`Fiction/${book.name}`, 'New.epub', false);
    await provider.deleteEntry('Fiction/New.epub', false);
    const paths = ['/special/approot', '/items/drive!app:/Books', '/items/books:/Library'];
    const entry = [...paths, '/items/library:/Fiction'];
    expect(urlPaths(urls())).toEqual([
      ...paths,
      '/items/library/children',
      ...entry,
      '/items/fiction:/A%20%23%25.epub:/content',
      ...entry,
      '/items/fiction:/A%20%23%25.epub',
      '/items/book-id',
      ...entry,
      '/items/fiction:/New.epub',
      '/items/book-id',
    ]);
    expect([3, 8, 14, 20].map((i) => init(i)?.method)).toEqual(['POST', 'PUT', 'PATCH', 'DELETE']);
  });

  it('rejects root mutations, traversal, and invalid configured paths before making requests', async () => {
    const { provider, fetchFn } = setup([], '', undefined, 'app');
    await expect(provider.deleteEntry('/', true)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(provider.renameEntry('', 'Other', true)).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    await expect(provider.createFolder('../', 'Other')).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    await expect(
      provider.uploadFile('', new File(['test'], '../settings.json'))
    ).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(provider.listDirectory('../')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(provider.getFileMeta('../settings.json')).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    expect(fetchFn).not.toHaveBeenCalled();
    const invalid = setup([], '../assets', undefined, 'app');
    await expect(invalid.provider.listDirectory('')).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    expect(invalid.fetchFn).not.toHaveBeenCalled();
  });

  it('does not follow shortcuts at Books or within the book tree', async () => {
    const shortcutFolder = () => Response.json({ id: 'outside', folder: {}, remoteItem: {} });
    const { provider, urls } = setup(
      [
        appFolder(),
        shortcutFolder(),
        appFolder(),
        folder('books'),
        shortcutFolder(),
        appFolder(),
        folder('books'),
        shortcutFolder(),
        appFolder(),
        folder('books'),
        Response.json({ ...book, remoteItem: {} }),
      ],
      '',
      undefined,
      'app'
    );
    await expect(provider.listDirectory('')).rejects.toMatchObject({ code: 'NOT_FOLDER' });
    await expect(provider.downloadFileStream('Shortcut/secret.epub')).rejects.toMatchObject({
      code: 'NOT_FOLDER',
    });
    await expect(provider.createFolder('Shortcut', 'New')).rejects.toMatchObject({
      code: 'NOT_FOLDER',
    });
    await expect(provider.deleteEntry(book.name, false)).rejects.toMatchObject({
      code: 'NOT_FILE',
    });
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/Books',
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books:/Shortcut',
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books:/Shortcut',
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books:/A%20%23%25.epub',
    ]);
  });

  it('reports app file creation denial without falling back to drive routes or requesting more access', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider, options, urls, init } = setup(
      [
        appFolder(),
        folder('books'),
        Response.json({ error: { code: 'accessDenied', message: UPLOAD_URL } }, { status: 403 }),
      ],
      '',
      undefined,
      'app',
      CHUNK_SIZE
    );
    const file = new File([new Uint8Array(CHUNK_SIZE + 1)], book.name);
    await expect(provider.uploadFile('', file)).rejects.toMatchObject({
      code: 'MISSING_PERMISSIONS',
      status: 403,
      rawDetail: 'accessDenied',
    });
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/Books',
      '/items/books/children',
    ]);
    expect(JSON.parse(String(init(2)?.body))).toEqual({
      name: file.name,
      file: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    });
    expect(options.getAccessToken.mock.calls).toEqual([[], [], []]);
    expect(options.authenticate).not.toHaveBeenCalled();
  });
});

describe('OneDriveProvider sync', () => {
  it('coalesces overlapping approot GETs and resolves the folder again on the next operation', async () => {
    const { provider, urls, init } = setup([
      appFolder(),
      notFound(),
      notFound(),
      appFolder(),
      notFound(),
    ]);
    await expect(
      Promise.all([provider.readSyncFile('first.json'), provider.readSyncFile('second.json')])
    ).resolves.toEqual([null, null]);
    await expect(provider.readSyncFile('later.json')).resolves.toBeNull();
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/first.json',
      '/items/drive!app:/second.json',
      '/special/approot',
      '/items/drive!app:/later.json',
    ]);
    expect(init(0)?.method ?? 'GET').toBe('GET');
  });

  it('shares a failed approot lookup without caching the failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider, options, urls } = setup([
      unauthorized(),
      unauthorized(),
      appFolder(),
      notFound(),
    ]);
    const results = await Promise.allSettled([
      provider.readSyncFile('first.json'),
      provider.readSyncFile('second.json'),
    ]);
    expect(results).toMatchObject([
      { status: 'rejected', reason: { code: 'AUTH_EXPIRED', status: 401 } },
      { status: 'rejected', reason: { code: 'AUTH_EXPIRED', status: 401 } },
    ]);
    await expect(provider.readSyncFile('later.json')).resolves.toBeNull();
    expect(options.getAccessToken.mock.calls).toEqual([[], [true], [], []]);
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/special/approot',
      '/special/approot',
      '/items/drive!app:/later.json',
    ]);
  });
  it('reads and deletes files under approot, treating missing files as absent', async () => {
    const syncFile = { ...book, id: 'drive!asset', '@microsoft.graph.downloadUrl': SIGNED_URL };
    const { provider, urls, init } = setup(
      [
        appFolder(),
        Response.json(syncFile),
        new Response(new Uint8Array([0, 255])),
        appFolder(),
        notFound(),
        appFolder(),
        Response.json(syncFile),
        new Response(null, { status: 204 }),
        appFolder(),
        notFound(),
      ],
      'Some Book Folder'
    );
    await expect(provider.readSyncFile('assets/id')).resolves.toEqual(new Uint8Array([0, 255]));
    expect(new Headers(init(2)?.headers).has('Authorization')).toBe(false);
    await expect(provider.readSyncFile('missing.json')).resolves.toBeNull();
    await provider.deleteSyncFile('assets/id');
    await provider.deleteSyncFile('missing.json');
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/assets/id',
      '/download',
      '/special/approot',
      '/items/drive!app:/missing.json',
      '/special/approot',
      '/items/drive!app:/assets/id',
      '/items/drive!asset',
      '/special/approot',
      '/items/drive!app:/missing.json',
    ]);
    expect(init(7)?.method).toBe('DELETE');
  });

  it('resolves the sync download URL by item ID, retrying without select if omitted', async () => {
    const syncFile = { ...book, id: 'drive!asset' };
    const { provider, urls, init } = setup(
      [
        appFolder(),
        Response.json(syncFile),
        Response.json({ id: syncFile.id }),
        Response.json({ ...syncFile, '@microsoft.graph.downloadUrl': SIGNED_URL }),
        new Response(new Uint8Array([0, 255])),
      ],
      'Some Book Folder'
    );
    await expect(provider.readSyncFile('assets/id')).resolves.toEqual(new Uint8Array([0, 255]));
    expect(urlPaths(urls()).slice(0, 2)).toEqual([
      '/special/approot',
      '/items/drive!app:/assets/id',
    ]);
    expect(urls().slice(2)).toEqual([
      `${DRIVE}/items/drive!asset?select=id,@microsoft.graph.downloadUrl`,
      `${DRIVE}/items/drive!asset`,
      SIGNED_URL,
    ]);
    expect(new Headers(init(3)?.headers).get('Authorization')).toBe('Bearer graph-token');
    expect(init(4)).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(new Headers(init(4)?.headers).has('Authorization')).toBe(false);
  });

  it('creates nested folders and reuses a folder created by another device before uploading', async () => {
    const { provider, urls, init } = setup([
      appFolder(),
      notFound(),
      Response.json({ id: 'assets-id', folder: {} }, { status: 201 }),
      notFound(),
      new Response(null, { status: 409 }),
      Response.json({ id: 'fonts-id', folder: {} }),
      Response.json({ id: 'asset' }, { status: 201 }),
    ]);
    const data = new Uint8Array([10, 20, 30]).subarray(1);
    await provider.writeSyncFile('assets/fonts/a % font', data, 'font/woff2');
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/assets',
      '/items/drive!app/children',
      '/items/assets-id:/fonts',
      '/items/assets-id/children',
      '/items/assets-id:/fonts',
      '/items/fonts-id:/a%20%25%20font:/content',
    ]);
    expect(init(2)?.method).toBe('POST');
    expect(JSON.parse(String(init(2)?.body))).toEqual({
      name: 'assets',
      folder: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    });
    expect(init(6)).toMatchObject({ method: 'PUT', body: data });
    expect(new Headers(init(6)?.headers).get('Content-Type')).toBe('font/woff2');
  });

  it('creates a sync file without overwrite or book write access', async () => {
    const { provider, urls, init } = setup(
      [appFolder(), folder('assets-id'), Response.json({}, { status: 201 })],
      'Some Book Folder'
    );
    expect(provider.canWrite).toBe(false);
    const data = new Uint8Array([10, 20, 30]).subarray(1);
    await provider.createSyncFile('assets/a % font', data, 'font/woff2');
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/assets',
      '/items/assets-id:/a%20%25%20font:/content',
    ]);
    expect(new URL(urls()[2]!).searchParams.get('@microsoft.graph.conflictBehavior')).toBe('fail');
    expect(init(2)).toMatchObject({ method: 'PUT', body: data });
    expect(new Headers(init(2)?.headers).get('Content-Type')).toBe('font/woff2');
  });

  it.each([409, 412, 403])('surfaces HTTP %i without falling back to overwrite', async (status) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider, urls } = setup([appFolder(), new Response(null, { status })]);
    await expect(
      provider.createSyncFile('progress-index.json.gz', new Uint8Array([1]))
    ).rejects.toMatchObject({ code: status === 403 ? 'MISSING_PERMISSIONS' : 'CONFLICT', status });
    expect(urlPaths(urls())).toEqual([
      '/special/approot',
      '/items/drive!app:/progress-index.json.gz:/content',
    ]);
    expect(new URL(urls()[1]!).searchParams.get('@microsoft.graph.conflictBehavior')).toBe('fail');
  });

  it('does not delete a sync directory or write through a shortcut', async () => {
    const { provider, fetchFn } = setup([
      appFolder(),
      Response.json({ id: 'assets-id', folder: {} }),
      appFolder(),
      Response.json({ id: 'shortcut-id', folder: {}, remoteItem: {} }),
    ]);
    await expect(provider.deleteSyncFile('assets')).rejects.toMatchObject({ code: 'NOT_FILE' });
    await expect(provider.writeSyncFile('assets/id', new Uint8Array())).rejects.toMatchObject({
      code: 'NOT_FOLDER',
    });
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it('does not advertise atomic sync writes or treat permission failures as absent files', async () => {
    const { provider, init } = setup([
      appFolder(),
      new Response(null, { status: 403 }),
      appFolder(),
      new Response(null, { status: 403 }),
    ]);
    expect(provider).not.toHaveProperty('readVersionedSyncFile');
    expect(provider).not.toHaveProperty('writeVersionedSyncFile');
    await expect(provider.readSyncFile('settings.json')).rejects.toMatchObject({
      code: 'MISSING_PERMISSIONS',
      status: 403,
    });
    await expect(provider.writeSyncFile('settings.json', new Uint8Array())).rejects.toMatchObject({
      code: 'MISSING_PERMISSIONS',
      status: 403,
    });
    expect(init(3)?.method).toBe('PUT');
  });
});
