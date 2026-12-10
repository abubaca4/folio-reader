import { describe, expect, it, vi } from 'vitest';
import { OneDriveProvider } from './OneDriveProvider';

const DRIVE = 'https://graph.microsoft.com/v1.0/me/drive';
const SIGNED_URL = 'https://storage.example.test/download?token=signed';
const MODIFIED = '2026-01-02T03:04:05Z';
const book = { id: 'book-id', name: 'A #%.epub', file: {}, size: 12, eTag: '"graph-tag"', lastModifiedDateTime: MODIFIED };
const appFolder = () => Response.json({ id: 'drive!app', folder: {} });
const notFound = () => new Response(null, { status: 404 });

function setup(responses: Response[], booksSubfolder = '') {
  const fetchFn = vi.fn<typeof fetch>();
  for (const response of responses) fetchFn.mockResolvedValueOnce(response);
  fetchFn.mockRejectedValue(new Error('Unexpected request'));
  const options = {
    sourceId: 'onedrive:personal',
    displayName: 'Personal OneDrive',
    booksSubfolder,
    accountId: 'personal-id',
    getAccessToken: vi.fn(async () => 'graph-token'),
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

const urlPaths = (urls: string[]) => urls.map((url) => new URL(url).pathname.replace('/v1.0/me/drive', ''));

describe('OneDriveProvider books', () => {
  it('delegates authentication and identifies a read-only source', async () => {
    const { provider, options } = setup([], '/Library//');
    expect(provider).toMatchObject({ providerType: 'onedrive', canWrite: false, sourceId: options.sourceId, displayName: options.displayName });
    expect(provider.getAccountLabel()).toBe('personal-id');
    expect(provider.getCatalogSourceIdentity()).toEqual({ providerType: 'onedrive', accountIdOrUrl: 'personal-id', booksSubfolder: 'Library' });
    await expect(provider.isAuthenticated()).resolves.toBe(true);
    await provider.authenticate();
    await provider.logout();
    expect(options.authenticate).toHaveBeenCalledOnce();
    expect(options.logout).toHaveBeenCalledOnce();
  });

  it('lists the root and follows Graph pagination without rewriting the cursor', async () => {
    const nextLink = `${DRIVE}/root/children?$skiptoken=opaque%2B%3D`;
    const { provider, urls, init } = setup([
      Response.json({ value: [{ id: 'folder-id', name: 'Books', folder: {} }], '@odata.nextLink': nextLink }),
      Response.json({ value: [book] }),
    ]);
    await expect(provider.listDirectory('')).resolves.toMatchObject([
      { id: 'folder-id', relativePath: 'Books', isFolder: true },
      { id: 'book-id', relativePath: 'A #%.epub', isFolder: false, eTag: book.eTag, size: 12, mtime: Date.parse(MODIFIED) },
    ]);
    expect(urlPaths(urls())).toEqual(['/root/children', '/root/children']);
    expect(urls()[1]).toBe(nextLink);
    for (const i of [0, 1]) {
      expect(new Headers(init(i)?.headers).get('Authorization')).toBe('Bearer graph-token');
      expect(init(i)).toMatchObject({ redirect: 'error', cache: 'no-store' });
    }
  });

  it.each(['https://graph.microsoft.com.evil.test/children', 'http://graph.microsoft.com/children', 'https://graph.microsoft.com:444/children'])('rejects an untrusted nextLink: %s', async (nextLink) => {
    const { provider, options, fetchFn } = setup([Response.json({ value: [], '@odata.nextLink': nextLink })]);
    await expect(provider.listDirectory('')).rejects.toThrow('Unexpected OneDrive Graph URL');
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(options.getAccessToken).toHaveBeenCalledOnce();
  });

  it('encodes each segment and keeps listing and metadata paths relative to the configured source', async () => {
    const { provider, urls } = setup([
      Response.json({ value: [book] }), Response.json(book), notFound(), notFound(),
    ], 'My Books/Книги');
    const relativePath = 'Sci Fi/A #%.epub';
    await expect(provider.listDirectory('/Sci Fi//')).resolves.toMatchObject([{ relativePath }]);
    await expect(provider.getFileMeta(relativePath)).resolves.toMatchObject({ relativePath, eTag: book.eTag });
    await expect(provider.getFileMeta('missing.epub')).resolves.toBeNull();
    await expect(provider.listDirectory('missing')).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(urlPaths(urls()).slice(0, 2)).toEqual([
      '/root:/My%20Books/%D0%9A%D0%BD%D0%B8%D0%B3%D0%B8/Sci%20Fi:/children',
      '/root:/My%20Books/%D0%9A%D0%BD%D0%B8%D0%B3%D0%B8/Sci%20Fi/A%20%23%25.epub',
    ]);
  });

  it('sends Range and AbortSignal to the signed URL but never sends Graph credentials', async () => {
    const payload = new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 3-5/12', ETag: 'storage-tag' } });
    const { provider, urls, init } = setup([Response.json({ ...book, '@microsoft.graph.downloadUrl': SIGNED_URL }), payload]);
    const signal = new AbortController().signal;
    const result = await provider.downloadFileRange(book.name, { startByte: 3, endByte: 5, signal });
    expect(result).toMatchObject({ status: 206, contentRangeStart: 3, contentRangeEnd: 5, totalSize: 12, eTag: book.eTag, lastModified: Date.parse(MODIFIED) });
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

  it('handles ignored ranges, CORS-hidden Content-Range, and HTTP 416', async () => {
    const meta = () => Response.json({ ...book, '@microsoft.graph.downloadUrl': SIGNED_URL });
    const { provider, init } = setup([
      meta(), new Response('0123456789ab'),
      meta(), new Response('abc', { status: 206, headers: { 'Content-Length': '3' } }),
      meta(), new Response(null, { status: 416 }),
      meta(), new Response('0123456789ab'),
    ]);
    const range = { startByte: 9 };
    const full = await provider.downloadFileRange(book.name, range);
    expect(full).toMatchObject({ status: 200, totalSize: 12, contentRangeStart: undefined });
    expect(await new Response(full.stream).text()).toBe('0123456789ab');
    await expect(provider.downloadFileRange(book.name, range)).resolves.toMatchObject({ status: 206, totalSize: 12 });
    await expect(provider.downloadFileRange(book.name, range)).rejects.toMatchObject({ code: 'RANGE_NOT_SATISFIABLE', status: 416 });
    expect(await new Response(await provider.downloadFileStream(book.name)).text()).toBe('0123456789ab');
    expect(new Headers(init(7)?.headers).has('Range')).toBe(false);
  });

  it('does not request an insecure download URL', async () => {
    const { provider, fetchFn } = setup([Response.json({ ...book, '@microsoft.graph.downloadUrl': 'http://storage.example.test' })]);
    await expect(provider.downloadFileStream(book.name)).rejects.toThrow('Invalid OneDrive download URL');
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});

describe('OneDriveProvider sync', () => {
  it('reads and deletes files under approot, treating missing files as absent', async () => {
    const syncFile = { ...book, id: 'drive!asset', '@microsoft.graph.downloadUrl': SIGNED_URL };
    const { provider, urls, init } = setup([
      appFolder(), Response.json(syncFile), new Response(new Uint8Array([0, 255])),
      appFolder(), notFound(), appFolder(), Response.json(syncFile), new Response(null, { status: 204 }),
      appFolder(), notFound(),
    ], 'Some Book Folder');
    await expect(provider.readSyncFile('assets/id')).resolves.toEqual(new Uint8Array([0, 255]));
    expect(new Headers(init(2)?.headers).has('Authorization')).toBe(false);
    await expect(provider.readSyncFile('missing.json')).resolves.toBeNull();
    await provider.deleteSyncFile('assets/id');
    await provider.deleteSyncFile('missing.json');
    expect(urlPaths(urls())).toEqual([
      '/special/approot', '/items/drive!app:/assets/id', '/download',
      '/special/approot', '/items/drive!app:/missing.json',
      '/special/approot', '/items/drive!app:/assets/id', '/items/drive!asset',
      '/special/approot', '/items/drive!app:/missing.json',
    ]);
    expect(init(7)?.method).toBe('DELETE');
  });

  it('creates nested folders and reuses a folder created by another device before uploading', async () => {
    const { provider, urls, init } = setup([
      appFolder(), notFound(), Response.json({ id: 'assets-id', folder: {} }, { status: 201 }),
      notFound(), new Response(null, { status: 409 }), Response.json({ id: 'fonts-id', folder: {} }),
      Response.json({ id: 'asset' }, { status: 201 }),
    ]);
    const data = new Uint8Array([10, 20, 30]).subarray(1);
    await provider.writeSyncFile('assets/fonts/a % font', data, 'font/woff2');
    expect(urlPaths(urls())).toEqual([
      '/special/approot', '/items/drive!app:/assets', '/items/drive!app/children',
      '/items/assets-id:/fonts', '/items/assets-id/children', '/items/assets-id:/fonts',
      '/items/fonts-id:/a%20%25%20font:/content',
    ]);
    expect(init(2)?.method).toBe('POST');
    expect(JSON.parse(String(init(2)?.body))).toEqual({ name: 'assets', folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
    expect(init(6)).toMatchObject({ method: 'PUT', body: data });
    expect(new Headers(init(6)?.headers).get('Content-Type')).toBe('font/woff2');
  });

  it('does not delete a sync directory or write through a shortcut', async () => {
    const { provider, fetchFn } = setup([
      appFolder(), Response.json({ id: 'assets-id', folder: {} }),
      appFolder(), Response.json({ id: 'shortcut-id', folder: {}, remoteItem: {} }),
    ]);
    await expect(provider.deleteSyncFile('assets')).rejects.toMatchObject({ code: 'NOT_FILE' });
    await expect(provider.writeSyncFile('assets/id', new Uint8Array())).rejects.toMatchObject({ code: 'NOT_FOLDER' });
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it('does not advertise atomic sync writes or treat permission failures as absent files', async () => {
    const { provider, init } = setup([
      appFolder(), new Response(null, { status: 403 }),
      appFolder(), new Response(null, { status: 403 }),
    ]);
    expect(provider).not.toHaveProperty('readVersionedSyncFile');
    expect(provider).not.toHaveProperty('writeVersionedSyncFile');
    await expect(provider.readSyncFile('settings.json')).rejects.toMatchObject({ code: 'MISSING_PERMISSIONS', status: 403 });
    await expect(provider.writeSyncFile('settings.json', new Uint8Array())).rejects.toMatchObject({ code: 'MISSING_PERMISSIONS', status: 403 });
    expect(init(3)?.method).toBe('PUT');
  });
});
