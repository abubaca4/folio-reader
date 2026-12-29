import { getAppRouteHash } from '@/router/hashRouter';
import { computeRuntimeRedirectUri, type DropboxKeyValueStorage } from '../dropbox/DropboxProvider';
import {
  getOneDriveAuthErrorCodes,
  isOneDriveClientId,
  type OneDriveBooksRoot,
  type OneDriveConnectionConfig,
} from '../onedrive/config';
import { normalizeRelativePosixPath } from '../providers';
import type { ConnectionStore } from '../connectionStore';
import { PENDING_OAUTH_STORAGE_KEY, PENDING_ONEDRIVE_KEY } from './pendingKeys';
import type { OAuthCallbackOutcome, PendingOneDriveLogin } from './types';

const ONEDRIVE_LOGIN_TIMEOUT = 30 * 60_000;

export class OneDriveConnectionAuth {
  constructor(
    private readonly store: ConnectionStore,
    private readonly sessionStorage: DropboxKeyValueStorage,
    private readonly saveOneDriveConnection: (
      next: OneDriveConnectionConfig,
      previous?: OneDriveConnectionConfig
    ) => Promise<void>
  ) {}

  async createPendingOneDriveAuth({
    clientId,
    booksSubfolder,
    sourceId,
    booksRoot,
    canWriteBooks,
    displayName,
  }: {
    clientId: string;
    booksSubfolder: string;
    sourceId?: string;
    booksRoot?: OneDriveBooksRoot;
    canWriteBooks?: boolean;
    displayName?: string;
  }): Promise<void> {
    const current = sourceId ? this.getOneDriveConnection(sourceId) : undefined;
    const previous: Partial<OneDriveConnectionConfig> = current ?? {};
    const root = booksRoot ?? previous.booksRoot ?? (current ? 'drive' : 'app');
    const writable = canWriteBooks ?? previous.canWriteBooks ?? false;
    return this.startOneDriveAuthorization(
      {
        clientId: previous.clientId ?? clientId,
        sourceId,
        booksRoot: root,
        booksSubfolder: previous.booksSubfolder ?? normalizeRelativePosixPath(booksSubfolder),
        canWriteBooks: root === 'drive' && writable,
        displayName: displayName?.trim() || previous.displayName,
        startedAt: Date.now(),
      },
      previous.accountId
    );
  }

  private getOneDriveConnection(sourceId: string): OneDriveConnectionConfig {
    const connection = this.store.getConnection(sourceId);
    if (connection?.providerType !== 'onedrive') throw new Error('OneDrive connection not found');
    return connection;
  }

  async updateOneDriveConnection({
    sourceId,
    booksRoot,
    booksSubfolder,
    canWriteBooks,
    metadataCatalogEnabled,
    clientId,
    displayName,
  }: {
    sourceId: string;
    booksRoot: OneDriveBooksRoot;
    booksSubfolder: string;
    canWriteBooks: boolean;
    metadataCatalogEnabled?: boolean;
    clientId?: string;
    displayName?: string;
  }): Promise<'saved' | 'redirecting'> {
    const existing = this.getOneDriveConnection(sourceId);
    const trimmedName = displayName?.trim();
    const next = {
      ...existing,
      displayName: trimmedName ? trimmedName : existing.displayName,
      booksRoot,
      booksSubfolder: normalizeRelativePosixPath(booksSubfolder),
      canWriteBooks: booksRoot === 'drive' && canWriteBooks,
      ...(metadataCatalogEnabled !== undefined ? { metadataCatalogEnabled } : {}),
    };
    const nextClientId = clientId?.trim().toLowerCase();
    if (nextClientId && nextClientId !== existing.clientId.toLowerCase()) {
      // A different app registration needs a fresh sign-in under that app.
      await this.startOneDriveAuthorization(
        {
          clientId: nextClientId,
          sourceId,
          booksRoot,
          booksSubfolder: next.booksSubfolder,
          canWriteBooks: next.canWriteBooks,
          displayName: next.displayName,
          startedAt: Date.now(),
        },
        existing.accountId
      );
      return 'redirecting';
    }
    const needsConsent =
      booksRoot === 'drive' &&
      (existing.booksRoot === 'app' || (next.canWriteBooks && !existing.canWriteBooks));
    if (needsConsent) {
      await this.startOneDriveAuthorization(
        {
          clientId: next.clientId,
          sourceId,
          booksRoot,
          booksSubfolder: next.booksSubfolder,
          canWriteBooks: next.canWriteBooks,
          displayName: next.displayName,
          startedAt: Date.now(),
        },
        existing.accountId
      );
      return 'redirecting';
    }
    await this.saveOneDriveConnection(next, existing);
    return 'saved';
  }

  private async startOneDriveAuthorization(
    pending: PendingOneDriveLogin,
    accountId?: string
  ): Promise<void> {
    const key = pending.clientId.trim().toLowerCase();
    if (!isOneDriveClientId(key)) throw new Error('Invalid Microsoft application client ID');
    pending.clientId = key;
    pending.returnHash =
      typeof window !== 'undefined' ? getAppRouteHash(window.location.hash) : undefined;
    const { startOneDriveLogin } = await import('../onedrive/oneDriveAuth');
    this.sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
    this.sessionStorage.setItem(PENDING_ONEDRIVE_KEY, JSON.stringify(pending));
    try {
      await startOneDriveLogin(
        key,
        computeRuntimeRedirectUri(),
        accountId,
        pending.canWriteBooks,
        pending.booksRoot
      );
    } catch (error) {
      this.sessionStorage.removeItem(PENDING_ONEDRIVE_KEY);
      throw error;
    }
  }

  readPendingOneDriveLogin(raw: string): PendingOneDriveLogin | null {
    try {
      const pending = JSON.parse(raw) as PendingOneDriveLogin;
      const age = Date.now() - pending.startedAt;
      return isOneDriveClientId(pending.clientId) &&
        Number.isFinite(age) &&
        age >= 0 &&
        age <= ONEDRIVE_LOGIN_TIMEOUT
        ? pending
        : null;
    } catch {
      return null;
    }
  }

  async completeOneDriveLogin(
    pending: PendingOneDriveLogin | null,
    url: URL,
    response: URLSearchParams
  ): Promise<OAuthCallbackOutcome> {
    const redirectUri = computeRuntimeRedirectUri(url.href);
    let stage = 'pending_session';
    try {
      if (!pending) throw new Error('Expired Microsoft sign-in');
      stage = 'msal_callback';
      const { finishOneDriveLogin } = await import('../onedrive/oneDriveAuth');
      const { accountId, canReadDrive, canWriteBooks } = await finishOneDriveLogin(
        pending.clientId,
        redirectUri,
        `#${response}`
      );
      stage = 'save_connection';
      return await this.completeConnection(
        pending,
        { accountId, canReadDrive, canWriteBooks },
        redirectUri
      );
    } catch (error) {
      const codes = getOneDriveAuthErrorCodes(error);
      console.warn('[OneDrive] Microsoft callback failed', { stage, redirectUri, ...codes });
      return {
        handled: true,
        providerType: 'onedrive',
        error: codes.microsoftCode ?? 'login_failed',
      };
    }
  }

  private async completeConnection(
    pending: PendingOneDriveLogin,
    account: { accountId: string; canReadDrive: boolean; canWriteBooks: boolean },
    redirectUri: string
  ): Promise<OAuthCallbackOutcome> {
    const { accountId, canReadDrive, canWriteBooks } = account;
    const booksRoot = pending.booksRoot === 'app' ? 'app' : 'drive';
    const state = this.store.getState();
    const matching = pending.sourceId
      ? this.store.getConnection(pending.sourceId)
      : state.connections.find(
          (conn) => conn.providerType === 'onedrive' && conn.accountId === accountId
        );
    const previous = matching?.providerType === 'onedrive' ? matching : undefined;
    if (pending.sourceId && (!previous || previous.accountId !== accountId)) {
      return rejectLogin('account_mismatch', 'account_mismatch', redirectUri);
    }
    const writable = booksRoot === 'drive' && pending.canWriteBooks === true;
    if (writable && !canWriteBooks) {
      return rejectLogin('book_write_scope_not_granted', 'write_not_granted', redirectUri);
    }
    if (booksRoot === 'drive' && !canReadDrive) {
      return rejectLogin('drive_read_scope_not_granted', 'login_failed', redirectUri);
    }
    return this.saveLogin(pending, accountId, booksRoot, writable && canWriteBooks, previous);
  }

  private async saveLogin(
    pending: PendingOneDriveLogin,
    accountId: string,
    booksRoot: OneDriveBooksRoot,
    canWriteBooks: boolean,
    previous?: OneDriveConnectionConfig
  ): Promise<OAuthCallbackOutcome> {
    const prior: Partial<OneDriveConnectionConfig> = previous ?? {};
    const sourceId = prior.sourceId ?? `onedrive:${accountId}`;
    const connection: OneDriveConnectionConfig = {
      sourceId,
      providerType: 'onedrive',
      displayName: pending.displayName?.trim() || prior.displayName || 'OneDrive',
      clientId: pending.clientId,
      booksSubfolder: pending.booksSubfolder,
      booksRoot,
      accountId,
      canWriteBooks,
      enabled: true,
      ...(prior.metadataCatalogEnabled !== undefined
        ? { metadataCatalogEnabled: prior.metadataCatalogEnabled }
        : {}),
    };
    await this.saveOneDriveConnection(connection, previous);
    return { handled: true, providerType: 'onedrive', sourceId };
  }
}

function rejectLogin(reason: string, error: string, redirectUri: string): OAuthCallbackOutcome {
  console.warn('[OneDrive] Microsoft callback rejected', { reason, redirectUri });
  return { handled: true, providerType: 'onedrive', error };
}
