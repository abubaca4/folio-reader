import { getAppRouteHash } from '@/router/hashRouter';
import {
  computeRuntimeRedirectUri,
  DEFAULT_DROPBOX_APP_KEY,
  DropboxProvider,
  type DropboxKeyValueStorage,
} from '../dropbox/DropboxProvider';
import type { ConnectionStore, PendingOAuthSession } from '../connectionStore';
import { PENDING_OAUTH_STORAGE_KEY, PENDING_ONEDRIVE_KEY } from './pendingKeys';
import type {
  ConnectionStoreOptions,
  DropboxConnectionConfig,
  OAuthCallbackOutcome,
} from './types';

type DropboxTokens = Awaited<ReturnType<DropboxProvider['exchangeOAuthCode']>>;
type DropboxLoginConfig = Pick<
  DropboxConnectionConfig,
  'displayName' | 'appKey' | 'booksSubfolder'
>;

function makeLoginConfig(
  sourceId: string,
  intended: Partial<DropboxLoginConfig>,
  existing: Partial<DropboxConnectionConfig>
): DropboxConnectionConfig {
  return {
    sourceId,
    providerType: 'dropbox',
    displayName: intended.displayName?.trim() || existing.displayName || 'Dropbox',
    appKey: intended.appKey?.trim() || existing.appKey?.trim() || DEFAULT_DROPBOX_APP_KEY,
    booksSubfolder: intended.booksSubfolder ?? existing.booksSubfolder ?? '',
    syncFolder: existing.syncFolder || '.cloudreader',
    enabled: true,
    metadataCatalogEnabled: existing.metadataCatalogEnabled ?? false,
    lastConnectedAt: existing.lastConnectedAt,
  };
}

function getDropboxConnection(connection: ReturnType<ConnectionStore['getConnection']>) {
  return connection?.providerType === 'dropbox' ? connection : undefined;
}

function isAccountMismatch(
  configuredId: string | undefined,
  tokenId: string | undefined,
  accountId: string
): boolean {
  return Boolean(
    (configuredId && configuredId !== accountId) || (tokenId && tokenId !== accountId)
  );
}

export class DropboxConnectionAuth {
  constructor(
    private readonly store: ConnectionStore,
    private readonly sessionStorage: DropboxKeyValueStorage,
    private readonly providerFactoryOptions: ConnectionStoreOptions['providerFactoryOptions'],
    private readonly getOrCreateDropboxProvider: (
      config: DropboxConnectionConfig
    ) => DropboxProvider,
    private readonly invalidateProvider: (sourceId: string) => void,
    private readonly selectDefaultSyncSource: (sourceId: string) => void
  ) {}

  /**
   * Prepare an OAuth 2.0 PKCE authorize URL for Dropbox and record pending source identity
   * in session storage before redirecting the browser.
   */
  async createPendingDropboxAuth(
    options: {
      sourceId?: string;
      appKey?: string;
      displayName?: string;
      booksSubfolder?: string;
      redirectUri?: string;
    } = {}
  ): Promise<{ url: string; state: string; sourceId: string; redirectUri: string }> {
    const { sourceId: requestedSourceId, redirectUri, ...intended } = options ?? {};
    const sourceId = requestedSourceId?.trim() || 'dropbox:default';
    const existing = getDropboxConnection(this.store.getConnection(sourceId));
    // Keep the intended config in the session until the code exchange succeeds.
    const cfg = makeLoginConfig(sourceId, intended, existing ?? {});
    const provider = new DropboxProvider({
      sourceId,
      appKey: cfg.appKey,
      ...this.providerFactoryOptions,
    });

    const pending: PendingOAuthSession = {
      sourceId: cfg.sourceId,
      providerType: 'dropbox',
      createdAt: (this.providerFactoryOptions?.now ?? Date.now)(),
      applyRemoteConfigIfEmpty: !intended.booksSubfolder?.trim(),
      appKey: cfg.appKey,
      displayName: cfg.displayName,
      booksSubfolder: cfg.booksSubfolder,
      isNewConnection: !existing,
      returnHash: typeof window !== 'undefined' ? getAppRouteHash(window.location.hash) : undefined,
    };

    try {
      const req = await provider.createAuthorizationRequest(
        redirectUri ?? computeRuntimeRedirectUri()
      );
      this.sessionStorage.removeItem(PENDING_ONEDRIVE_KEY);
      this.sessionStorage.setItem(
        PENDING_OAUTH_STORAGE_KEY,
        JSON.stringify({ ...pending, state: req.state })
      );
      return {
        ...req,
        sourceId: cfg.sourceId,
      };
    } catch (error) {
      this.sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
      throw error;
    }
  }

  readPendingOAuth(): PendingOAuthSession | null {
    try {
      const raw = this.sessionStorage.getItem(PENDING_OAUTH_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<PendingOAuthSession>;
      if (typeof parsed.sourceId === 'string' && parsed.sourceId.trim()) {
        return {
          sourceId: parsed.sourceId.trim(),
          providerType: 'dropbox',
          createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
          applyRemoteConfigIfEmpty: Boolean(parsed.applyRemoteConfigIfEmpty),
          ...(typeof parsed.appKey === 'string' && parsed.appKey.trim()
            ? { appKey: parsed.appKey.trim() }
            : {}),
          ...(typeof parsed.displayName === 'string' && parsed.displayName.trim()
            ? { displayName: parsed.displayName.trim() }
            : {}),
          ...(typeof parsed.booksSubfolder === 'string'
            ? { booksSubfolder: parsed.booksSubfolder }
            : {}),
          ...(typeof parsed.isNewConnection === 'boolean'
            ? { isNewConnection: parsed.isNewConnection }
            : {}),
          state: typeof parsed.state === 'string' ? parsed.state : undefined,
          returnHash: getAppRouteHash(parsed.returnHash),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  async completeLogin(
    href: string,
    pending: PendingOAuthSession | null
  ): Promise<OAuthCallbackOutcome> {
    const targetSourceId = this.getCallbackSourceId(pending);
    const existingConn = getDropboxConnection(this.store.getConnection(targetSourceId));
    const cfg = makeLoginConfig(targetSourceId, pending ?? {}, existingConn ?? {});
    const provider = new DropboxProvider({
      sourceId: cfg.sourceId,
      appKey: cfg.appKey,
      ...this.providerFactoryOptions,
    });

    try {
      const tokens = await provider.exchangeOAuthCode(href);
      const configuredId = existingConn?.accountId;
      const tokenId = existingConn ? provider.getAccountLabel() : undefined;
      if (isAccountMismatch(configuredId, tokenId, tokens.accountId)) {
        return {
          handled: true,
          providerType: 'dropbox',
          sourceId: targetSourceId,
          error: 'account_mismatch',
        };
      }

      const knownConnection = configuredId || tokenId ? existingConn : undefined;
      const previous = knownConnection ?? this.findDropboxAccount(tokens.accountId);
      const sourceId = this.saveLogin(cfg, tokens, previous);
      const allowAutoSub =
        pending?.applyRemoteConfigIfEmpty ?? !existingConn?.booksSubfolder.trim();
      return await this.applyLoginCloudConfig(sourceId, allowAutoSub);
    } catch (err) {
      return {
        handled: true,
        sourceId: targetSourceId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private getCallbackSourceId(pending: PendingOAuthSession | null): string {
    return (
      pending?.sourceId ??
      this.store.getState().connections.find((conn) => conn.providerType === 'dropbox')?.sourceId ??
      'dropbox:default'
    );
  }

  private findDropboxAccount(accountId: string | undefined): DropboxConnectionConfig | undefined {
    return this.store
      .getState()
      .connections.find(
        (conn): conn is DropboxConnectionConfig =>
          conn.providerType === 'dropbox' &&
          (conn.accountId ?? this.getOrCreateDropboxProvider(conn).getAccountLabel()) === accountId
      );
  }

  private saveLogin(
    cfg: DropboxConnectionConfig,
    tokens: DropboxTokens,
    previous?: DropboxConnectionConfig
  ): string {
    const sourceId = previous?.sourceId ?? `dropbox:${tokens.accountId}`;
    const tokenProvider = new DropboxProvider({
      sourceId,
      appKey: cfg.appKey,
      ...this.providerFactoryOptions,
    });
    tokenProvider.saveOAuthTokens(tokens);
    this.invalidateProvider(sourceId);
    this.store.upsertDropboxConnection({
      sourceId,
      displayName: cfg.displayName,
      appKey: cfg.appKey,
      booksSubfolder: cfg.booksSubfolder,
      syncFolder: previous?.syncFolder ?? cfg.syncFolder,
      enabled: true,
      metadataCatalogEnabled: previous?.metadataCatalogEnabled ?? cfg.metadataCatalogEnabled,
      accountId: tokens.accountId,
      lastConnectedAt: (this.providerFactoryOptions?.now ?? Date.now)(),
    });
    this.selectDefaultSyncSource(sourceId);
    return sourceId;
  }

  private async applyLoginCloudConfig(
    sourceId: string,
    allowAutoSub: boolean
  ): Promise<OAuthCallbackOutcome> {
    let appliedCloudConfigSubfolder: string | undefined;
    const remoteApplied = await this.store.applyRemoteCloudConfig(sourceId, {
      allowAutoApplySubfolder: allowAutoSub,
    });
    if (remoteApplied.appliedSubfolder) {
      appliedCloudConfigSubfolder = remoteApplied.appliedSubfolder;
    } else if (!remoteApplied.found) {
      await this.store.persistCloudConfigForConnection(sourceId);
    }

    return {
      handled: true,
      sourceId,
      ...(appliedCloudConfigSubfolder ? { appliedCloudConfigSubfolder } : {}),
    };
  }
}
