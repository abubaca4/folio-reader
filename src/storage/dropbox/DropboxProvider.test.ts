import { describe, expect, it, vi } from 'vitest';
import { en } from '@/i18n/en';
import { ru } from '@/i18n/ru';
import { type CloudErrorCode, CloudStorageError, formatCloudError } from '@/storage/errors';
import {
  computeRuntimeRedirectUri,
  DropboxApiError,
  type DropboxKeyValueStorage,
  DropboxProvider,
  encodeDropboxApiArg,
  generatePkceChallenge,
} from './DropboxProvider';

function createMockStorage(initial: Record<string, string> = {}): DropboxKeyValueStorage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v);
    },
    removeItem: (k) => {
      store.delete(k);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DropboxProvider', () => {
  it('computes dynamic runtime redirectUri without query or hash on subpaths', () => {
    expect(
      computeRuntimeRedirectUri('https://user.github.io/folio-reader/?code=abc&state=1#/settings')
    ).toBe('https://user.github.io/folio-reader/');
    expect(computeRuntimeRedirectUri('https://nas.local/apps/reader/index.html#/library')).toBe(
      'https://nas.local/apps/reader/'
    );
    expect(computeRuntimeRedirectUri('http://localhost:5173/')).toBe('http://localhost:5173/');
  });

  it('escapes Cyrillic and Unicode characters cleanly in Dropbox-API-Arg header', () => {
    const encoded = encodeDropboxApiArg({ path: '/Книги/Дорога домой.fb2' });
    expect(encoded).not.toMatch(/[^\x00-\x7f]/);
    expect(JSON.parse(encoded)).toEqual({ path: '/Книги/Дорога домой.fb2' });
  });

  it('performs full client-side OAuth 2.0 PKCE authorize + code exchange without client_secret', async () => {
    const tokenStorage = createMockStorage();
    const pkceStorage = createMockStorage();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('https://api.dropboxapi.com/oauth2/token');
      expect(init?.method).toBe('POST');
      const form = new URLSearchParams(String(init?.body ?? ''));
      expect(form.get('grant_type')).toBe('authorization_code');
      expect(form.get('code')).toBe('auth-code-123');
      expect(form.get('client_id')).toBe('public-app-key');
      expect(form.get('redirect_uri')).toBe('https://example.org/reader/');
      expect(form.get('client_secret')).toBeNull();
      expect(form.get('code_verifier')).toBeTruthy();

      return jsonResponse({
        access_token: 'dbx-access-1',
        refresh_token: 'dbx-refresh-1',
        expires_in: 14400,
        account_id: 'dbid:AAA111222',
      });
    });

    const provider = new DropboxProvider({
      sourceId: 'dropbox:work',
      appKey: 'public-app-key',
      fetchFn: fetchMock,
      tokenStorage,
      pkceStorage,
      now: () => 1_000_000,
    });

    expect(await provider.isAuthenticated()).toBe(false);

    const req = await provider.createAuthorizationRequest('https://example.org/reader/');
    const authUrl = new URL(req.url);
    expect(authUrl.origin + authUrl.pathname).toBe('https://www.dropbox.com/oauth2/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe('public-app-key');
    expect(authUrl.searchParams.get('response_type')).toBe('code');
    expect(authUrl.searchParams.get('token_access_type')).toBe('offline');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://example.org/reader/');

    // Verify S256 challenge matches persisted codeVerifier.
    const savedPkce = JSON.parse(
      pkceStorage.getItem('folio-reader:dropbox:pkce:dropbox:work') ?? '{}'
    ) as { codeVerifier: string };
    expect(authUrl.searchParams.get('code_challenge')).toBe(
      await generatePkceChallenge(savedPkce.codeVerifier)
    );

    // Mismatched state rejects cleanly.
    await expect(
      provider.handleOAuthCallback('https://example.org/reader/?code=auth-code-123&state=wrong')
    ).rejects.toThrow(/state mismatch/i);

    const tokens = await provider.handleOAuthCallback(
      `https://example.org/reader/?code=auth-code-123&state=${encodeURIComponent(req.state)}`
    );
    expect(tokens.accessToken).toBe('dbx-access-1');
    expect(tokens.refreshToken).toBe('dbx-refresh-1');
    expect(tokens.expiresAt).toBe(1_000_000 + 14_400_000);
    expect(await provider.isAuthenticated()).toBe(true);
    expect(provider.getAccountLabel()).toBe('dbid:AAA111222');
    expect(provider.formatSourceUri('SciFi/Dune.epub')).toBe(
      'dbid%3AAAA111222@dropbox:/SciFi/Dune.epub'
    );
  });

  it('deduplicates concurrent token refreshes and retries once on 401', async () => {
    let clock = 5_000_000;
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'stale-access',
        refreshToken: 'refresh-tok',
        expiresAt: clock - 10_000,
      }),
    });

    let refreshCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/oauth2/token')) {
        refreshCount += 1;
        return jsonResponse({
          access_token: 'fresh-access',
          refresh_token: 'rotated-refresh',
          expires_in: 7200,
        });
      }
      if (url.endsWith('/2/files/list_folder')) {
        return jsonResponse({ entries: [], cursor: 'c1', has_more: false });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const provider = new DropboxProvider({
      appKey: 'app-key',
      fetchFn: fetchMock,
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => clock,
    });

    // Trigger two simultaneous listDirectory calls while expired -> only ONE refresh call.
    const [r1, r2] = await Promise.all([
      provider.listDirectory(''),
      provider.listDirectory('Books'),
    ]);
    expect(r1).toEqual([]);
    expect(r2).toEqual([]);
    expect(refreshCount).toBe(1);

    // Even with non-expired timestamp, a 401 response forces refresh and succeeds on retry.
    clock += 1000;
    let listAttempt = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/oauth2/token')) {
        refreshCount += 1;
        return jsonResponse({ access_token: 'retried-access', expires_in: 3600 });
      }
      listAttempt += 1;
      if (listAttempt === 1) {
        return jsonResponse({ error_summary: 'expired_access_token/' }, 401);
      }
      return jsonResponse({ entries: [], cursor: 'c2', has_more: false });
    });

    await expect(provider.listDirectory('')).resolves.toEqual([]);
    expect(refreshCount).toBe(2);
    expect(listAttempt).toBe(2);
  });

  it('lists directories with continue pagination, App Folder subfolder prefix, and providerHash', async () => {
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'valid-token',
        refreshToken: 'refresh-tok',
        expiresAt: 9_999_999_999,
      }),
    });

    const createdFolderCalls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (url.endsWith('/2/files/create_folder_v2')) {
        createdFolderCalls.push(String(body.path ?? ''));
        return jsonResponse({ error_summary: 'path/conflict/folder/' }, 409);
      }
      if (url.endsWith('/2/files/list_folder')) {
        expect(body.path).toBe('/Library/SciFi');
        return jsonResponse({
          entries: [
            {
              '.tag': 'folder',
              id: 'id:fld1',
              name: 'Fanfics',
              path_display: '/Library/SciFi/Fanfics',
            },
            {
              '.tag': 'deleted',
              name: 'Old.fb2',
              path_display: '/Library/SciFi/Old.fb2',
            },
          ],
          cursor: 'cursor-page-1',
          has_more: true,
        });
      }
      if (url.endsWith('/2/files/list_folder/continue')) {
        expect(body.cursor).toBe('cursor-page-1');
        return jsonResponse({
          entries: [
            {
              '.tag': 'file',
              id: 'id:file1',
              name: 'SWvsWH40K.epub',
              path_display: '/Library/SciFi/SWvsWH40K.epub',
              size: 1234567,
              rev: '015f0001abc',
              content_hash: 'dbx-sha-block-hash-999',
              server_modified: '2026-10-01T12:00:00Z',
            },
          ],
          cursor: 'cursor-page-2',
          has_more: false,
        });
      }
      if (url.endsWith('/2/files/get_metadata')) {
        if (body.path === '/Library/Missing.fb2') {
          return jsonResponse({ error_summary: 'path/not_found/...' }, 409);
        }
        return jsonResponse({
          '.tag': 'file',
          id: 'id:file1',
          name: 'SWvsWH40K.epub',
          path_display: '/Library/SciFi/SWvsWH40K.epub',
          size: 1234567,
          rev: '015f0001abc',
          content_hash: 'dbx-sha-block-hash-999',
          server_modified: '2026-10-01T12:00:00Z',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new DropboxProvider({
      appKey: 'app-key',
      booksSubfolder: '/Library/',
      fetchFn: fetchMock,
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
    });

    const entries = await provider.listDirectory('SciFi');
    expect(createdFolderCalls).toHaveLength(0);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      id: 'id:fld1',
      name: 'Fanfics',
      relativePath: 'SciFi/Fanfics',
      isFolder: true,
      size: 0,
      mtime: 0,
      eTag: undefined,
      providerHash: undefined,
    });
    expect(entries[1]).toEqual({
      id: 'id:file1',
      name: 'SWvsWH40K.epub',
      relativePath: 'SciFi/SWvsWH40K.epub',
      isFolder: false,
      size: 1234567,
      mtime: Date.parse('2026-10-01T12:00:00Z'),
      eTag: '015f0001abc',
      providerHash: 'dbx-sha-block-hash-999',
    });

    const meta = await provider.getFileMeta('SciFi/SWvsWH40K.epub');
    expect(meta?.providerHash).toBe('dbx-sha-block-hash-999');
    expect(await provider.getFileMeta('Missing.fb2')).toBeNull();
  });

  it('does not call create_folder_v2 when /Books already exists, and creates it lazily only on path/not_found', async () => {
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'valid-token',
        expiresAt: 9_999_999_999,
      }),
    });

    // 1. Existing /Books -> zero create_folder_v2 calls!
    const existingCalls: string[] = [];
    const existingProvider = new DropboxProvider({
      appKey: 'app-key',
      booksSubfolder: '/Books',
      fetchFn: vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        existingCalls.push(url);
        if (url.endsWith('/2/files/list_folder')) {
          return jsonResponse({ entries: [], cursor: 'c1', has_more: false });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
    });
    await existingProvider.listDirectory('');
    await existingProvider.listDirectory('Sub');
    expect(existingCalls.filter((u) => u.endsWith('/2/files/create_folder_v2'))).toHaveLength(0);

    // 2. Missing /Books -> list_folder returns 409 path/not_found once, creates /Books once, and caches existence
    let booksFolderExists = false;
    const lazyCalls: string[] = [];
    const lazyProvider = new DropboxProvider({
      appKey: 'app-key',
      booksSubfolder: '/Books',
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        lazyCalls.push(url);
        if (url.endsWith('/2/files/list_folder')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
          if (body.path === '/Books' && !booksFolderExists) {
            return jsonResponse({ error_summary: 'path/not_found/..' }, 409);
          }
          return jsonResponse({ entries: [], cursor: 'c1', has_more: false });
        }
        if (url.endsWith('/2/files/create_folder_v2')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
          expect(body.path).toBe('/Books');
          booksFolderExists = true;
          return jsonResponse({ metadata: { name: 'Books', path_display: '/Books' } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
    });

    await lazyProvider.listDirectory('');
    await lazyProvider.listDirectory('Sub');
    expect(lazyCalls.filter((u) => u.endsWith('/2/files/create_folder_v2'))).toHaveLength(1);
  });

  it('stores cloud-config.json in /.cloudreader/cloud-config.json, falls back to legacy /cloud-config.json, and avoids 409 download when absent', async () => {
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'valid-token',
        expiresAt: 9_999_999_999,
      }),
    });

    // 1. Fresh empty App Folder (no .cloudreader folder, no cloud-config.json) -> ZERO /files/download calls and ZERO 409s
    const calls1: Array<{ url: string; status: number }> = [];
    const emptyProvider = new DropboxProvider({
      appKey: 'app-key',
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
      fetchFn: vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.endsWith('/2/files/list_folder')) {
          calls1.push({ url, status: 200 });
          return jsonResponse({ entries: [], cursor: 'c1', has_more: false });
        }
        throw new Error(`Should never call ${url} when cloud-config.json is absent`);
      }),
    });
    expect(await emptyProvider.readCloudConfigFile()).toBeNull();
    // Second read uses session cache -> zero extra network calls
    expect(await emptyProvider.readCloudConfigFile()).toBeNull();
    expect(calls1).toHaveLength(1);
    expect(calls1.every((c) => c.status === 200)).toBe(true);

    // 2. Legacy /cloud-config.json present at root while /.cloudreader exists without config -> migrates on write to /.cloudreader/cloud-config.json
    const uploadedPaths: string[] = [];
    const legacyBytes = new TextEncoder().encode('{"schemaVersion":1,"booksSubfolder":"Legacy"}');
    const legacyProvider = new DropboxProvider({
      appKey: 'app-key',
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/2/files/list_folder')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
          if (body.path === '') {
            return jsonResponse({
              entries: [
                { '.tag': 'folder', id: 'f1', name: '.cloudreader', path_display: '/.cloudreader' },
                {
                  '.tag': 'file',
                  id: 'c1',
                  name: 'cloud-config.json',
                  path_display: '/cloud-config.json',
                  size: legacyBytes.byteLength,
                },
              ],
              has_more: false,
            });
          }
          if (body.path === '/.cloudreader') {
            return jsonResponse({ entries: [], has_more: false });
          }
        }
        if (url === 'https://content.dropboxapi.com/2/files/download') {
          const arg = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}') as {
            path: string;
          };
          expect(arg.path).toBe('/cloud-config.json');
          return new Response(new Uint8Array(legacyBytes), { status: 200 });
        }
        if (url === 'https://content.dropboxapi.com/2/files/upload') {
          const arg = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}') as {
            path: string;
          };
          uploadedPaths.push(arg.path);
          return jsonResponse({ name: arg.path });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    });

    const readLegacy = await legacyProvider.readCloudConfigFile();
    expect(new TextDecoder().decode(readLegacy!)).toBe(
      '{"schemaVersion":1,"booksSubfolder":"Legacy"}'
    );
    const unifiedBytes = new TextEncoder().encode('{"schemaVersion":1,"booksSubfolder":"New"}');
    await legacyProvider.writeCloudConfigFile(unifiedBytes);
    expect(uploadedPaths).toEqual(['/.cloudreader/cloud-config.json']);
  });

  it('streams downloads and implements SyncProvider read/write/delete under /.cloudreader/', async () => {
    const syncFiles = new Map<string, Uint8Array>();
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'valid-token',
        expiresAt: 9_999_999_999,
      }),
    });

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url === 'https://content.dropboxapi.com/2/files/download') {
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as { path: string };
        if (arg.path === '/Книги/Test.fb2') {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        }
        const stored = syncFiles.get(arg.path);
        if (!stored) {
          return jsonResponse({ error_summary: 'path/not_found/.' }, 409);
        }
        return new Response(new Uint8Array(stored), { status: 200 });
      }

      if (url === 'https://content.dropboxapi.com/2/files/upload') {
        expect(headers.get('Content-Type')).toBe('application/octet-stream');
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as {
          path: string;
          mode: string;
        };
        expect(arg.mode).toBe('overwrite');
        const body = init?.body as Uint8Array;
        syncFiles.set(arg.path, new Uint8Array(body));
        return jsonResponse({ name: arg.path });
      }

      if (url === 'https://api.dropboxapi.com/2/files/delete_v2') {
        const { path } = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        if (!syncFiles.has(path)) {
          return jsonResponse({ error_summary: 'path_lookup/not_found/.' }, 409);
        }
        syncFiles.delete(path);
        return jsonResponse({ metadata: { name: path } });
      }

      if (url === 'https://api.dropboxapi.com/2/auth/token/revoke') {
        return new Response(null, { status: 200 });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new DropboxProvider({
      appKey: 'app-key',
      fetchFn: fetchMock,
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
    });

    // BookSourceProvider downloadFileStream with Cyrillic path
    const stream = await provider.downloadFileStream('Книги/Test.fb2');
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    expect(chunks.reduce((sum, c) => sum + c.byteLength, 0)).toBe(4);

    // SyncProvider operations under /.cloudreader/
    expect(await provider.readSyncFile('recent.json')).toBeNull();
    const payload = new TextEncoder().encode('{"recent":[]}');
    await provider.writeSyncFile('recent.json', payload, 'application/json');
    expect(syncFiles.has('/.cloudreader/recent.json')).toBe(true);

    const readBack = await provider.readSyncFile('recent.json');
    expect(readBack).toEqual(payload);

    await provider.deleteSyncFile('recent.json');
    expect(await provider.readSyncFile('recent.json')).toBeNull();
    // Deleting again is idempotent (ignores 409 not_found).
    await expect(provider.deleteSyncFile('recent.json')).resolves.toBeUndefined();

    // Logout clears stored tokens cleanly.
    await provider.logout();
    expect(await provider.isAuthenticated()).toBe(false);
    await expect(provider.listDirectory('')).rejects.toBeInstanceOf(DropboxApiError);
  });

  it('reads bytes with their rev and performs strict create/update under the sync root', async () => {
    const path = 'progress-index.json.gz';
    const bytes = Uint8Array.of(17);
    const fetchFn = vi.fn<typeof fetch>();
    const provider = new DropboxProvider({
      syncFolder: 'sync',
      fetchFn,
      tokenStorage: createMockStorage({
        'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
          accessToken: 'token',
          expiresAt: Date.now() + 3600000,
        }),
      }),
    });
    const argAt = (i: number) =>
      JSON.parse(new Headers(fetchFn.mock.calls[i]![1]?.headers).get('Dropbox-API-Arg')!);
    fetchFn.mockResolvedValueOnce(jsonResponse({ error_summary: 'path/not_found/...' }, 409));
    expect(await provider.readVersionedSyncFile(path)).toEqual({ data: null, version: null });
    fetchFn.mockResolvedValueOnce(jsonResponse({}));
    await provider.writeVersionedSyncFile(path, bytes, null);
    expect(argAt(1)).toMatchObject({
      path: `/sync/${path}`,
      mode: 'add',
      strict_conflict: true,
      autorename: false,
    });

    fetchFn.mockResolvedValueOnce(
      new Response(bytes, { headers: { 'Dropbox-API-Result': '{"rev":"r1"}' } })
    );
    const snapshot = await provider.readVersionedSyncFile(path);
    expect(snapshot).toEqual({ data: bytes, version: 'r1' });
    expect(fetchFn.mock.calls[2]![0]).toBe('https://content.dropboxapi.com/2/files/download');
    expect(argAt(2)).toEqual({ path: `/sync/${path}` });
    fetchFn.mockResolvedValueOnce(jsonResponse({}));
    await provider.writeVersionedSyncFile(path, bytes, snapshot.version, 'application/gzip');
    expect(argAt(3)).toMatchObject({
      path: `/sync/${path}`,
      mode: { '.tag': 'update', update: 'r1' },
      strict_conflict: true,
      autorename: false,
    });
    expect(fetchFn.mock.calls[3]![0]).toBe('https://content.dropboxapi.com/2/files/upload');
    for (const [expected, error] of [
      [null, 'path/conflict/file'],
      ['old', 'path/conflict/file'],
      ['deleted', 'path/not_found'],
    ] as const) {
      fetchFn.mockResolvedValueOnce(jsonResponse({ error_summary: error }, 409));
      await expect(provider.writeVersionedSyncFile(path, bytes, expected)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    }
    fetchFn.mockResolvedValueOnce(new Response(bytes));
    await expect(provider.readVersionedSyncFile(path)).rejects.toThrow(/revision/);
    expect(fetchFn).toHaveBeenCalledTimes(8);
  });

  it('maps all official Dropbox API v2 HTTP, tag, and network errors to typed CloudStorageError codes and clean en/ru messages', async () => {
    const createProviderForError = (impl: typeof fetch) =>
      new DropboxProvider({
        appKey: 'app-key',
        fetchFn: impl,
        tokenStorage: createMockStorage({
          'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
            accessToken: 'valid-token',
            expiresAt: 9_999_999_999,
          }),
        }),
        pkceStorage: createMockStorage(),
        now: () => 1_000,
      });

    const cases: Array<{
      name: string;
      status: number;
      body: unknown;
      expectedCode: CloudErrorCode;
      op?: 'write' | 'list' | 'download';
    }> = [
      {
        name: '409 path/insufficient_space/',
        status: 409,
        body: {
          error_summary: 'path/insufficient_space/...',
          error: { '.tag': 'path', reason: { '.tag': 'insufficient_space' } },
        },
        expectedCode: 'INSUFFICIENT_SPACE',
        op: 'write',
      },
      {
        name: '409 nested insufficient_space without error_summary',
        status: 409,
        body: { error: { '.tag': 'path', path: { '.tag': 'insufficient_space' } } },
        expectedCode: 'INSUFFICIENT_SPACE',
        op: 'write',
      },
      {
        name: '401 expired_access_token',
        status: 401,
        body: { error_summary: 'expired_access_token/...' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        name: '401 invalid_access_token / user_suspended',
        status: 401,
        body: { error_summary: 'user_suspended/' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        name: '403 missing_scope',
        status: 403,
        body: { error_summary: 'missing_scope/files.content.write' },
        expectedCode: 'MISSING_PERMISSIONS',
      },
      {
        name: '403 no_write_permission',
        status: 403,
        body: { error_summary: 'no_write_permission/' },
        expectedCode: 'MISSING_PERMISSIONS',
      },
      {
        name: '409 path/not_found/',
        status: 409,
        body: { error_summary: 'path/not_found/...' },
        expectedCode: 'NOT_FOUND',
        op: 'download',
      },
      {
        name: '409 path/not_file/',
        status: 409,
        body: { error_summary: 'path/not_file/...' },
        expectedCode: 'NOT_FILE',
        op: 'download',
      },
      {
        name: '409 path/not_folder/',
        status: 409,
        body: { error_summary: 'path/not_folder/...' },
        expectedCode: 'NOT_FOLDER',
      },
      {
        name: '409 path/conflict/file/',
        status: 409,
        body: { error_summary: 'path/conflict/file/' },
        expectedCode: 'CONFLICT',
        op: 'write',
      },
      {
        name: '409 malformed_path / disallowed_name',
        status: 409,
        body: { error_summary: 'malformed_path/' },
        expectedCode: 'INVALID_PATH',
      },
      {
        name: '409 restricted_content',
        status: 409,
        body: { error_summary: 'restricted_content/' },
        expectedCode: 'RESTRICTED_CONTENT',
        op: 'download',
      },
      {
        name: '429 too_many_requests',
        status: 429,
        body: { error_summary: 'too_many_requests/...' },
        expectedCode: 'RATE_LIMITED',
      },
      {
        name: '409 too_many_write_operations',
        status: 409,
        body: { error_summary: 'too_many_write_operations/...' },
        expectedCode: 'RATE_LIMITED',
        op: 'write',
      },
      {
        name: '413 payload_too_large',
        status: 413,
        body: { error_summary: 'payload_too_large/' },
        expectedCode: 'PAYLOAD_TOO_LARGE',
        op: 'write',
      },
      {
        name: '503 server unavailable',
        status: 503,
        body: { error_summary: 'service_unavailable' },
        expectedCode: 'SERVER_ERROR',
      },
    ];

    const translateEn = (k: keyof typeof en, params?: Record<string, string | number>) => {
      let s: string = en[k];
      if (params) {
        for (const [pk, pv] of Object.entries(params)) {
          s = s.replaceAll(`{${pk}}`, String(pv));
        }
      }
      return s;
    };
    const translateRu = (k: keyof typeof ru, params?: Record<string, string | number>) => {
      let s: string = ru[k];
      if (params) {
        for (const [pk, pv] of Object.entries(params)) {
          s = s.replaceAll(`{${pk}}`, String(pv));
        }
      }
      return s;
    };

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const tc of cases) {
        const provider = createProviderForError(async () => jsonResponse(tc.body, tc.status));
        let caught: unknown;
        try {
          if (tc.op === 'write') {
            await provider.writeSyncFile('progress-index.json.gz', new Uint8Array([1, 2]));
          } else if (tc.op === 'download') {
            await provider.downloadFileStream('Books/Missing.epub');
          } else {
            await provider.listDirectory('');
          }
        } catch (err) {
          caught = err;
        }
        expect(caught, tc.name).toBeInstanceOf(CloudStorageError);
        const cloudErr = caught as CloudStorageError;
        expect(cloudErr.code, tc.name).toBe(tc.expectedCode);
        expect(cloudErr.providerType).toBe('dropbox');
        expect(cloudErr.status).toBe(tc.status);
        expect(cloudErr.rawDetail).toBeTruthy();

        const msgEn = formatCloudError(cloudErr, translateEn);
        const msgRu = formatCloudError(cloudErr, translateRu);
        expect(msgEn).not.toContain('error_summary');
        expect(msgRu).not.toContain('error_summary');
        expect(msgEn.length).toBeGreaterThan(10);
        expect(msgRu.length).toBeGreaterThan(10);
      }

      // Specific EN & RU copy check for INSUFFICIENT_SPACE
      const spaceErr = new CloudStorageError({
        code: 'INSUFFICIENT_SPACE',
        providerType: 'dropbox',
        status: 409,
        rawDetail: 'path/insufficient_space/',
      });
      expect(formatCloudError(spaceErr, translateEn)).toBe(
        'Your Dropbox storage is full. Free up space in Dropbox to continue syncing.'
      );
      expect(formatCloudError(spaceErr, translateRu)).toBe(
        'В вашем Dropbox закончилось место. Освободите место в Dropbox, чтобы продолжить синхронизацию.'
      );

      // Network TypeError maps cleanly to NETWORK_ERROR
      const offlineProvider = createProviderForError(async () => {
        throw new TypeError('Failed to fetch');
      });
      let netErr: unknown;
      try {
        await offlineProvider.listDirectory('');
      } catch (err) {
        netErr = err;
      }
      expect(netErr).toBeInstanceOf(CloudStorageError);
      expect((netErr as CloudStorageError).code).toBe('NETWORK_ERROR');
      expect(formatCloudError(netErr, translateEn)).toContain('Network error');
      expect(formatCloudError(netErr, translateRu)).toContain('Ошибка сети');
    } finally {
      consoleErrorSpy.mockRestore();
      consoleWarnSpy.mockRestore();
    }
  });

  it('implements native searchFiles via /2/files/search_v2 filtering to folders and supported book formats', async () => {
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'valid-token',
        expiresAt: 9_999_999_999,
      }),
    });

    const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push({ url, body });

      if (url.endsWith('/2/files/create_folder_v2')) {
        return jsonResponse({ metadata: { name: 'Library', path_display: '/Library' } });
      }
      if (url.endsWith('/2/files/search_v2')) {
        return jsonResponse({
          matches: [
            {
              metadata: {
                '.tag': 'metadata',
                metadata: {
                  '.tag': 'folder',
                  id: 'id:fld-dune',
                  name: 'Dune Series',
                  path_display: '/Library/SciFi/Dune Series',
                },
              },
            },
            {
              metadata: {
                '.tag': 'metadata',
                metadata: {
                  '.tag': 'file',
                  id: 'id:file-dune',
                  name: 'Dune.fb2.zip',
                  path_display: '/Library/SciFi/Dune.fb2.zip',
                  size: 4096,
                  rev: 'rev-dune',
                  content_hash: 'hash-dune',
                  server_modified: '2026-11-01T10:00:00Z',
                },
              },
            },
            {
              metadata: {
                '.tag': 'metadata',
                metadata: {
                  '.tag': 'file',
                  id: 'id:file-jpg',
                  name: 'DuneCover.jpg',
                  path_display: '/Library/SciFi/DuneCover.jpg',
                  size: 512,
                },
              },
            },
          ],
          has_more: true,
          cursor: 'search-cursor-1',
        });
      }
      if (url.endsWith('/2/files/search/continue_v2')) {
        expect(body.cursor).toBe('search-cursor-1');
        return jsonResponse({
          matches: [
            {
              metadata: {
                '.tag': 'metadata',
                metadata: {
                  '.tag': 'file',
                  id: 'id:file-messiah',
                  name: 'Dune Messiah.epub',
                  path_display: '/Library/SciFi/Dune Messiah.epub',
                  size: 8192,
                  server_modified: '2026-11-02T12:00:00Z',
                },
              },
            },
          ],
          has_more: false,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const provider = new DropboxProvider({
      appKey: 'app-key',
      booksSubfolder: '/Library',
      fetchFn: fetchMock,
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
    });

    expect(await provider.searchFiles('   ')).toEqual([]);

    const results = await provider.searchFiles('dune', 'SciFi');
    expect(seenBodies.find((c) => c.url.endsWith('/2/files/search_v2'))?.body).toEqual({
      query: 'dune',
      options: {
        path: '/Library/SciFi',
        max_results: 100,
        file_status: 'active',
        filename_only: false,
      },
    });
    expect(results.map((r) => [r.name, r.relativePath, r.isFolder])).toEqual([
      ['Dune Series', 'SciFi/Dune Series', true],
      ['Dune.fb2.zip', 'SciFi/Dune.fb2.zip', false],
      ['Dune Messiah.epub', 'SciFi/Dune Messiah.epub', false],
    ]);
  });

  it('stores, reads, and deletes custom asset binaries under /.cloudreader/assets/<id> inside App Folder', async () => {
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'valid-token',
        expiresAt: 9_999_999_999,
      }),
    });

    const files = new Map<string, Uint8Array>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith('/files/upload')) {
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') || '{}') as { path: string };
        files.set(arg.path, new Uint8Array(init?.body as Uint8Array));
        return jsonResponse({ name: arg.path.split('/').pop(), path_display: arg.path });
      }
      if (url.endsWith('/files/download')) {
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') || '{}') as { path: string };
        const hit = files.get(arg.path);
        if (!hit) {
          return jsonResponse({ error_summary: 'path/not_found/..' }, 409);
        }
        return new Response(hit.slice(), { status: 200 });
      }
      if (url.endsWith('/files/delete_v2')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        const existed = files.delete(body.path);
        return existed
          ? jsonResponse({ metadata: { name: 'deleted' } })
          : jsonResponse({ error_summary: 'path_lookup/not_found/..' }, 409);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const provider = new DropboxProvider({
      appKey: 'app-key',
      fetchFn: fetchMock,
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
    });

    const bgBytes = new Uint8Array([137, 80, 78, 71, 13, 10]);
    await provider.writeSyncFile('assets/bg-paper.png', bgBytes, 'image/png');
    expect(files.has('/.cloudreader/assets/bg-paper.png')).toBe(true);
    expect(await provider.readSyncFile('assets/bg-paper.png')).toEqual(bgBytes);

    await provider.deleteSyncFile('assets/bg-paper.png');
    expect(await provider.readSyncFile('assets/bg-paper.png')).toBeNull();
    // Deleting missing file ignores 409 path_lookup/not_found
    await expect(provider.deleteSyncFile('assets/bg-paper.png')).resolves.toBeUndefined();

    // downloadFileRange sends Range header on /2/files/download and reads rev/size/server_modified from Dropbox-API-Result
    let seenRange: string | null = null;
    const rangeDbx = new DropboxProvider({
      appKey: 'app-key',
      tokenStorage,
      pkceStorage: createMockStorage(),
      now: () => 1_000,
      fetchFn: async (_input, init) => {
        seenRange = new Headers(init?.headers).get('Range');
        if (seenRange === 'bytes=900-999') {
          return new Response('Range error', { status: 416 });
        }
        return new Response(new Uint8Array([5, 6, 7, 8]), {
          status: 206,
          headers: {
            'Content-Range': 'bytes 0-3/12',
            'Dropbox-API-Result': JSON.stringify({
              name: 'Book.epub',
              rev: '015frev99',
              size: 12,
              server_modified: '2026-11-05T10:00:00Z',
            }),
          },
        });
      },
    });
    const dbxRange = await rangeDbx.downloadFileRange('Book.epub', { startByte: 0, endByte: 3 });
    expect(seenRange).toBe('bytes=0-3');
    expect(dbxRange.status).toBe(206);
    expect(dbxRange.rev).toBe('015frev99');
    expect(dbxRange.totalSize).toBe(12);
    expect(dbxRange.lastModified).toBe(Date.parse('2026-11-05T10:00:00Z'));
    await expect(
      rangeDbx.downloadFileRange('Book.epub', { startByte: 900, endByte: 999 })
    ).rejects.toMatchObject({ code: 'RANGE_NOT_SATISFIABLE', status: 416 });
  });

  it('supports createFolder, simple & chunked uploadFile, renameEntry (move_v2), and deleteEntry (delete_v2)', async () => {
    const tokenStorage = createMockStorage({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'tok-write-1',
        expiresAt: Date.now() + 3_600_000,
      }),
    });

    const apiCalls: Array<{ url: string; body?: unknown; arg?: unknown }> = [];
    const uploadedSessions = new Map<string, Uint8Array[]>();

    const provider = new DropboxProvider({
      appKey: 'app-key',
      booksSubfolder: 'Books',
      tokenStorage,
      pkceStorage: createMockStorage(),
      uploadSessionThresholdBytes: 1024, // lower threshold for fast chunked test
      uploadChunkSizeBytes: 500,
      fetchFn: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const apiArgRaw = headers.get('Dropbox-API-Arg');
        const arg = apiArgRaw ? (JSON.parse(apiArgRaw) as Record<string, unknown>) : undefined;
        let parsedBody: unknown = undefined;
        if (typeof init?.body === 'string') {
          parsedBody = JSON.parse(init.body);
        }
        apiCalls.push({ url, body: parsedBody, arg });

        if (url === 'https://api.dropboxapi.com/2/files/create_folder_v2') {
          const bodyObj = parsedBody as { path: string };
          if (bodyObj.path.endsWith('/Existing')) {
            return new Response(JSON.stringify({ error_summary: 'path/conflict/folder/' }), {
              status: 409,
            });
          }
          return new Response(JSON.stringify({ metadata: { name: 'SciFi' } }), { status: 200 });
        }
        if (url === 'https://content.dropboxapi.com/2/files/upload') {
          return new Response(JSON.stringify({ name: 'small.fb2' }), { status: 200 });
        }
        if (url === 'https://content.dropboxapi.com/2/files/upload_session/start') {
          uploadedSessions.set('sess-1', [new Uint8Array(init?.body as Uint8Array)]);
          return new Response(JSON.stringify({ session_id: 'sess-1' }), { status: 200 });
        }
        if (url === 'https://content.dropboxapi.com/2/files/upload_session/append_v2') {
          uploadedSessions.get('sess-1')?.push(new Uint8Array(init?.body as Uint8Array));
          return new Response(null, { status: 200 });
        }
        if (url === 'https://content.dropboxapi.com/2/files/upload_session/finish') {
          uploadedSessions.get('sess-1')?.push(new Uint8Array(init?.body as Uint8Array));
          return new Response(JSON.stringify({ name: 'big.epub' }), { status: 200 });
        }
        if (url === 'https://api.dropboxapi.com/2/files/move_v2') {
          return new Response(JSON.stringify({ metadata: { name: 'Renamed.epub' } }), {
            status: 200,
          });
        }
        if (url === 'https://api.dropboxapi.com/2/files/delete_v2') {
          return new Response(JSON.stringify({ metadata: { name: 'Old.epub' } }), { status: 200 });
        }
        throw new Error(`Unexpected Dropbox write URL: ${url}`);
      },
    });

    expect(provider.canWrite).toBe(true);

    // 1. createFolder + 409 conflict mapping + client-side name validation
    await provider.createFolder('Fantasy', 'SciFi');
    expect(apiCalls.at(-1)?.body).toEqual({ path: '/Books/Fantasy/SciFi', autorename: false });
    await expect(provider.createFolder('', 'Existing')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(provider.createFolder('', 'Bad/Name')).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });

    // 2. Simple upload (<= threshold)
    const smallFile = new File([new Uint8Array([1, 2, 3, 4])], 'small.fb2');
    const smallProg: number[] = [];
    await provider.uploadFile('Fantasy', smallFile, (loaded) => smallProg.push(loaded));
    expect(smallProg.at(-1)).toBe(4);
    expect(apiCalls.at(-1)?.url).toBe('https://content.dropboxapi.com/2/files/upload');
    expect(apiCalls.at(-1)?.arg).toMatchObject({
      path: '/Books/Fantasy/small.fb2',
      mode: 'overwrite',
    });

    // 3. Chunked upload session (> threshold): 1,250 bytes in 500-byte chunks -> start + append_v2 + finish
    const largeBytes = new Uint8Array(1250);
    for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = i % 251;
    const bigFile = new File([largeBytes], 'big.epub');
    const chunkProg: number[] = [];
    await provider.uploadFile('Fantasy', bigFile, (loaded) => chunkProg.push(loaded));
    expect(chunkProg).toEqual([0, 500, 1000, 1250]);
    const chunks = uploadedSessions.get('sess-1') ?? [];
    expect(chunks.map((c) => c.byteLength)).toEqual([500, 500, 250]);

    // 4. renameEntry (move_v2) + deleteEntry (delete_v2)
    await provider.renameEntry('Fantasy/Old.epub', 'Renamed.epub', false);
    expect(apiCalls.at(-1)?.body).toEqual({
      from_path: '/Books/Fantasy/Old.epub',
      to_path: '/Books/Fantasy/Renamed.epub',
      autorename: false,
    });
    await provider.deleteEntry('Fantasy/Renamed.epub', false);
    expect(apiCalls.at(-1)?.body).toEqual({ path: '/Books/Fantasy/Renamed.epub' });
  });
});
