import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CloudStorageError, DEFAULT_ONEDRIVE_CLIENT_ID } from '@/storage';
import { CloudConnectionsModal } from './CloudConnectionsModal';

const mocks = vi.hoisted(() => {
  const connection = {
    providerType: 'onedrive',
    sourceId: 'onedrive:personal',
    displayName: 'Personal books',
    clientId: '11111111-1111-4111-8111-111111111111',
    booksSubfolder: 'Library/Books',
    accountId: 'account-id',
    enabled: true,
  } as const;
  const provider = { sourceId: connection.sourceId, isAuthenticated: async () => true };
  return {
    connection,
    provider,
    state: { connections: [connection], activeSyncSourceId: null as string | null },
    store: {
      createPendingOneDriveAuth: vi.fn<(payload: { clientId: string; booksSubfolder: string; sourceId?: string }) => Promise<void>>(),
      getBookSourceProviders: () => [provider],
      getConnection: () => connection,
      getSyncProvider: () => provider,
      removeConnection: vi.fn(async (_sourceId: string) => {}),
      setActiveSyncSourceId: vi.fn(),
    },
    engine: {
      probeSyncBackend: vi.fn(async () => ({ hasRemoteData: false })),
      switchSyncBackend: vi.fn(async () => ({ outcome: 'synced' })),
      notifySyncBackendChanged: vi.fn(async () => {}),
    },
  };
});

vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  DEFAULT_ONEDRIVE_CLIENT_ID: '22222222-2222-4222-8222-222222222222',
  useCloudConnections: () => [mocks.state, mocks.store],
  getPersistedProgressIndex: async () => [],
  listBooks: async () => [],
}));

vi.mock('@/sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/sync')>()),
  getCloudSyncEngine: () => mocks.engine,
}));

let root: HTMLDivElement;
const notify = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.activeSyncSourceId = null;
  mocks.store.createPendingOneDriveAuth.mockReset().mockResolvedValue(undefined);
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
});

function byTestId<T extends HTMLElement>(id: string): T {
  const element = root.querySelector<T>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element;
}

async function openModal() {
  await act(() => render(h(CloudConnectionsModal, { open: true, onClose: vi.fn(), onNotify: notify }), root));
}

it('prefills the OneDrive client ID and delegates add to the redirect registry without a source ID', async () => {
  await openModal();
  await act(() => byTestId('add-connection-btn').click());
  const providerSelect = byTestId<HTMLSelectElement>('add-provider-type-select');
  await act(() => {
    providerSelect.value = 'onedrive';
    providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(byTestId<HTMLInputElement>('onedrive-client-id-input').value).toBe(DEFAULT_ONEDRIVE_CLIENT_ID);
  const subfolder = byTestId<HTMLInputElement>('onedrive-subfolder-input');
  await act(() => {
    subfolder.value = ' Library/Books ';
    subfolder.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(() => byTestId('onedrive-connect-submit').click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
    clientId: DEFAULT_ONEDRIVE_CLIENT_ID,
    booksSubfolder: 'Library/Books',
  });
});

it('reconnects with the saved OneDrive settings and reports a localized error without exposing provider details', async () => {
  mocks.store.createPendingOneDriveAuth.mockRejectedValueOnce(new CloudStorageError({
    code: 'NETWORK_ERROR',
    providerType: 'onedrive',
    rawDetail: 'raw provider response',
  }));
  await openModal();
  const { sourceId, clientId, booksSubfolder } = mocks.connection;
  const card = byTestId(`conn-card-${sourceId}`);
  expect(byTestId(`conn-readonly-badge-${sourceId}`)).toBeTruthy();
  expect(card.querySelector('[data-testid^="edit-"]')).toBeNull();
  expect(card.querySelector('[data-testid^="catalog-toggle-"]')).toBeNull();
  await act(() => byTestId(`reconnect-onedrive-${sourceId}`).click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({ sourceId, clientId, booksSubfolder });
  expect(notify).toHaveBeenCalledWith(expect.stringMatching(/network error/i));
  expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('raw provider response'));
});

it('selects OneDrive as a sync backend and removes it through the shared connection flow', async () => {
  await openModal();
  const { sourceId } = mocks.connection;
  const syncSelect = byTestId<HTMLSelectElement>('drawer-sync-backend-select');
  await act(() => {
    syncSelect.value = sourceId;
    syncSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(mocks.engine.probeSyncBackend).toHaveBeenCalledWith(mocks.provider, sourceId);
  await vi.waitFor(() => expect(mocks.store.setActiveSyncSourceId).toHaveBeenCalledWith(sourceId));

  mocks.state.activeSyncSourceId = sourceId;
  await openModal();
  await act(() => byTestId(`remove-conn-${sourceId}`).click());
  expect(mocks.store.removeConnection).toHaveBeenCalledWith(sourceId);
  await vi.waitFor(() => expect(mocks.engine.notifySyncBackendChanged).toHaveBeenCalledWith(null));
});
