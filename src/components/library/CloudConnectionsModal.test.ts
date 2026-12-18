import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CloudStorageError, DEFAULT_ONEDRIVE_CLIENT_ID } from '@/storage';
import { updateReaderSettings } from '@/storage/settingsStore';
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
    state: {
      connections: [connection] as Array<
        typeof connection & { booksRoot?: 'app' | 'drive'; canWriteBooks?: boolean }
      >,
      activeSyncSourceId: null as string | null,
    },
    store: {
      createPendingOneDriveAuth:
        vi.fn<
          (payload: {
            clientId: string;
            booksSubfolder: string;
            sourceId?: string;
            booksRoot?: 'app' | 'drive';
            canWriteBooks?: boolean;
          }) => Promise<void>
        >(),
      updateOneDriveConnection:
        vi.fn<
          (payload: {
            sourceId: string;
            booksRoot: 'app' | 'drive';
            booksSubfolder: string;
            canWriteBooks: boolean;
          }) => Promise<'saved' | 'redirecting'>
        >(),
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

function enableAppKeyFields() {
  updateReaderSettings((p) => ({ ...p, showCloudAppKeys: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  updateReaderSettings((p) => ({ ...p, showCloudAppKeys: false }));
  mocks.state.activeSyncSourceId = null;
  mocks.state.connections = [mocks.connection];
  mocks.store.createPendingOneDriveAuth.mockReset().mockResolvedValue(undefined);
  mocks.store.updateOneDriveConnection.mockReset().mockResolvedValue('saved');
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  vi.restoreAllMocks();
});

function byTestId<T extends HTMLElement>(id: string): T {
  const element = root.querySelector<T>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element;
}

async function openModal() {
  await act(() =>
    render(h(CloudConnectionsModal, { open: true, onClose: vi.fn(), onNotify: notify }), root)
  );
}

async function openOneDriveForm() {
  await openModal();
  await act(() => byTestId('add-connection-btn').click());
  await changeSelect('add-provider-type-select', 'onedrive');
}

async function changeSelect(id: string, value: string) {
  const select = byTestId<HTMLSelectElement>(id);
  await act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function openOneDriveEdit() {
  await openModal();
  await act(() => byTestId(`edit-onedrive-${mocks.connection.sourceId}`).click());
}

it('defaults new OneDrive connections to the app folder without asking for drive write access', async () => {
  enableAppKeyFields();
  await openOneDriveForm();
  expect(byTestId<HTMLInputElement>('onedrive-client-id-input').value).toBe(
    DEFAULT_ONEDRIVE_CLIENT_ID
  );
  expect(byTestId<HTMLSelectElement>('onedrive-books-root-select').value).toBe('app');
  expect(root.querySelector('[data-testid="onedrive-write-access-checkbox"]')).toBeNull();
  expect(root.textContent).toContain('creates a Books folder inside its app folder');
  // App mode uses the fixed Books folder: no subfolder choice is offered.
  expect(root.querySelector('[data-testid="onedrive-subfolder-input"]')).toBeNull();
  await act(() => byTestId('onedrive-connect-submit').click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
    clientId: DEFAULT_ONEDRIVE_CLIENT_ID,
    booksRoot: 'app',
    booksSubfolder: '',
  });
});

it('requests OneDrive write access only after opt-in and resets the opt-in for the next add', async () => {
  await openOneDriveForm();
  await changeSelect('onedrive-books-root-select', 'drive');
  const checkbox = byTestId<HTMLInputElement>('onedrive-write-access-checkbox');
  expect(checkbox.checked).toBe(false);
  expect(
    document.getElementById(checkbox.getAttribute('aria-describedby')!)?.textContent
  ).toContain('Files.ReadWrite');
  await act(() => checkbox.click());
  expect(checkbox.checked).toBe(true);
  await act(async () => byTestId('onedrive-connect-submit').click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
    clientId: DEFAULT_ONEDRIVE_CLIENT_ID,
    booksRoot: 'drive',
    booksSubfolder: '',
    canWriteBooks: true,
  });

  await act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  await openOneDriveForm();
  expect(byTestId<HTMLSelectElement>('onedrive-books-root-select').value).toBe('app');
  await changeSelect('onedrive-books-root-select', 'drive');
  expect(byTestId<HTMLInputElement>('onedrive-write-access-checkbox').checked).toBe(false);
  await act(() => byTestId('onedrive-connect-submit').click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenLastCalledWith({
    clientId: DEFAULT_ONEDRIVE_CLIENT_ID,
    booksRoot: 'drive',
    booksSubfolder: '',
  });
});

it('reports a client ID missing its final character and accepts the full ID on retry', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  enableAppKeyFields();
  await openOneDriveForm();
  const input = byTestId<HTMLInputElement>('onedrive-client-id-input');
  async function submit(value: string) {
    await act(() => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => byTestId('onedrive-connect-submit').click());
  }
  await submit(DEFAULT_ONEDRIVE_CLIENT_ID.slice(0, -1));
  expect(root.textContent).toContain('35 characters; it must have 36');
  expect(warn).toHaveBeenCalledExactlyOnceWith('[OneDrive] Client ID validation failed', {
    reason: 'invalid_length',
    length: 35,
    expectedLength: 36,
    groupLengths: [8, 4, 4, 4, 11],
  });
  expect(mocks.store.createPendingOneDriveAuth).not.toHaveBeenCalled();
  await submit(DEFAULT_ONEDRIVE_CLIENT_ID);
  expect(root.textContent).not.toContain('35 characters');
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
    clientId: DEFAULT_ONEDRIVE_CLIENT_ID,
    booksRoot: 'app',
    booksSubfolder: '',
  });
});

it('reconnects with the saved OneDrive settings and reports a localized error without exposing provider details', async () => {
  mocks.store.createPendingOneDriveAuth.mockRejectedValueOnce(
    new CloudStorageError({
      code: 'NETWORK_ERROR',
      providerType: 'onedrive',
      rawDetail: 'raw provider response',
    })
  );
  await openModal();
  const { sourceId, clientId, booksSubfolder } = mocks.connection;
  const card = byTestId(`conn-card-${sourceId}`);
  expect(byTestId(`conn-readonly-badge-${sourceId}`)).toBeTruthy();
  expect(byTestId(`edit-onedrive-${sourceId}`)).toBeTruthy();
  expect(card.querySelector('[data-testid^="catalog-toggle-"]')).toBeNull();
  await openOneDriveEdit();
  expect(byTestId(`catalog-toggle-${sourceId}`)).toBeTruthy();
  await act(() => byTestId(`reconnect-onedrive-${sourceId}`).click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
    sourceId,
    clientId,
    booksRoot: 'drive',
    booksSubfolder,
    displayName: mocks.connection.displayName,
  });
  expect(notify).toHaveBeenCalledWith(expect.stringMatching(/network error/i));
  expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('raw provider response'));
});

it('offers an explicit write upgrade in the edit form without changing its identity or folder', async () => {
  await openModal();
  const { sourceId, clientId, booksSubfolder } = mocks.connection;
  expect(byTestId(`conn-readonly-badge-${sourceId}`)).toBeTruthy();
  expect(document.querySelector(`[data-testid="upgrade-onedrive-${sourceId}"]`)).toBeNull();
  await openOneDriveEdit();
  const upgrade = byTestId(`upgrade-onedrive-${sourceId}`);
  expect(document.getElementById(upgrade.getAttribute('aria-describedby')!)?.textContent).toContain(
    'not just the books folder'
  );
  await act(() => upgrade.click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
    sourceId,
    clientId,
    booksRoot: 'drive',
    booksSubfolder,
    canWriteBooks: true,
  });
  await vi.waitFor(() =>
    expect((byTestId('conn-back-btn') as HTMLButtonElement).disabled).toBe(false)
  );
  await act(() => byTestId('conn-back-btn').click());
  await vi.waitFor(() => expect(byTestId(`conn-readonly-badge-${sourceId}`)).toBeTruthy());
});

it.each([false, true])(
  'preserves the saved OneDrive write setting (%s) on ordinary reconnect',
  async (canWriteBooks) => {
    mocks.state.connections = [{ ...mocks.connection, canWriteBooks }];
    await openModal();
    const { sourceId, clientId, booksSubfolder } = mocks.connection;
    const card = byTestId(`conn-card-${sourceId}`);
    expect(Boolean(card.querySelector(`[data-testid="conn-readonly-badge-${sourceId}"]`))).toBe(
      !canWriteBooks
    );
    expect(card.querySelector(`[data-testid="upgrade-onedrive-${sourceId}"]`)).toBeNull();
    await openOneDriveEdit();
    expect(Boolean(root.querySelector(`[data-testid="upgrade-onedrive-${sourceId}"]`))).toBe(
      !canWriteBooks
    );
    await act(() => byTestId(`reconnect-onedrive-${sourceId}`).click());
    expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
      sourceId,
      clientId,
      booksRoot: 'drive',
      booksSubfolder,
      displayName: mocks.connection.displayName,
      canWriteBooks,
    });
  }
);

it('reconnects an app-folder connection without a drive write upgrade or read-only badge', async () => {
  mocks.state.connections = [{ ...mocks.connection, booksRoot: 'app' }];
  await openModal();
  const { sourceId, clientId, booksSubfolder } = mocks.connection;
  const card = byTestId(`conn-card-${sourceId}`);
  expect(card.querySelector('[data-testid^="conn-readonly-badge-"]')).toBeNull();
  expect(card.querySelector('[data-testid^="upgrade-onedrive-"]')).toBeNull();
  await openOneDriveEdit();
  expect(root.querySelector('[data-testid^="upgrade-onedrive-"]')).toBeNull();
  await act(() => byTestId(`reconnect-onedrive-${sourceId}`).click());
  expect(mocks.store.createPendingOneDriveAuth).toHaveBeenCalledExactlyOnceWith({
    sourceId,
    clientId,
    booksRoot: 'app',
    booksSubfolder,
    displayName: mocks.connection.displayName,
  });
});

it('edits a legacy drive connection without changing its Client ID or carrying drive write access to the app folder', async () => {
  mocks.state.connections = [{ ...mocks.connection, canWriteBooks: true }];
  await openOneDriveEdit();
  expect(byTestId<HTMLSelectElement>('onedrive-books-root-select').value).toBe('drive');
  expect(byTestId<HTMLInputElement>('onedrive-write-access-checkbox').checked).toBe(true);
  expect(root.querySelector('[data-testid="onedrive-client-id-input"]')).toBeNull();
  const nameInput = byTestId<HTMLInputElement>('onedrive-name-input');
  expect(nameInput.value).toBe(mocks.connection.displayName);
  await act(() => {
    nameInput.value = ' Renamed OD ';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const subfolder = byTestId<HTMLInputElement>('onedrive-subfolder-input');
  expect(subfolder.value).toBe(mocks.connection.booksSubfolder);
  await act(() => {
    subfolder.value = ' Novels ';
    subfolder.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await changeSelect('onedrive-books-root-select', 'app');
  expect(root.querySelector('[data-testid="onedrive-write-access-checkbox"]')).toBeNull();
  // The subfolder field hides in app mode, but the stored draft value is preserved.
  expect(root.querySelector('[data-testid="onedrive-subfolder-input"]')).toBeNull();
  await act(async () => byTestId('onedrive-save-edit-submit').click());
  expect(mocks.store.updateOneDriveConnection).toHaveBeenCalledExactlyOnceWith({
    sourceId: mocks.connection.sourceId,
    booksRoot: 'app',
    booksSubfolder: 'Novels',
    canWriteBooks: false,
    clientId: mocks.connection.clientId,
    displayName: 'Renamed OD',
  });
  expect(root.querySelector('[data-testid="edit-onedrive-form"]')).toBeNull();
  expect(mocks.store.createPendingOneDriveAuth).not.toHaveBeenCalled();
});

it('keeps the edit draft after an error and delegates a drive permission change to the store for redirect', async () => {
  mocks.state.connections = [{ ...mocks.connection, booksRoot: 'app' }];
  mocks.store.updateOneDriveConnection
    .mockRejectedValueOnce(new Error('raw provider response'))
    .mockResolvedValueOnce('redirecting');
  await openOneDriveEdit();
  expect(byTestId<HTMLSelectElement>('onedrive-books-root-select').value).toBe('app');
  await changeSelect('onedrive-books-root-select', 'drive');
  const checkbox = byTestId<HTMLInputElement>('onedrive-write-access-checkbox');
  expect(checkbox.checked).toBe(false);
  await act(() => checkbox.click());
  await act(async () => byTestId('onedrive-save-edit-submit').click());
  expect(root.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not save OneDrive connection changes'
  );
  expect(root.textContent).not.toContain('raw provider response');
  expect(checkbox.checked).toBe(true);
  await act(async () => byTestId('onedrive-save-edit-submit').click());
  expect(mocks.store.updateOneDriveConnection).toHaveBeenLastCalledWith({
    sourceId: mocks.connection.sourceId,
    booksRoot: 'drive',
    booksSubfolder: mocks.connection.booksSubfolder,
    canWriteBooks: true,
    clientId: mocks.connection.clientId,
    displayName: mocks.connection.displayName,
  });
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(byTestId('edit-onedrive-form')).toBeTruthy();
  expect(mocks.store.createPendingOneDriveAuth).not.toHaveBeenCalled();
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
  expect(mocks.store.removeConnection).not.toHaveBeenCalled();
  await act(() => byTestId('confirm-dialog-confirm').click());
  expect(mocks.store.removeConnection).toHaveBeenCalledWith(sourceId);
  await vi.waitFor(() => expect(mocks.engine.notifySyncBackendChanged).toHaveBeenCalledWith(null));
});

it('hides cloud app key fields by default and shows them when the synced setting is enabled', async () => {
  await openModal();
  await act(() => byTestId('add-connection-btn').click());
  expect(root.querySelector('[data-testid="dropbox-app-key-input"]')).toBeNull();
  expect(byTestId('dropbox-name-input')).toBeTruthy();
  expect(byTestId<HTMLInputElement>('dropbox-subfolder-input').value).toBe('Books');
  await changeSelect('add-provider-type-select', 'onedrive');
  expect(root.querySelector('[data-testid="onedrive-client-id-input"]')).toBeNull();
  expect(byTestId('onedrive-name-input')).toBeTruthy();
  enableAppKeyFields();
  await vi.waitFor(() => {
    expect(byTestId('onedrive-client-id-input')).toBeTruthy();
  });
});
