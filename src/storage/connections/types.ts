import type { DropboxKeyValueStorage, DropboxProviderOptions } from '../dropbox/DropboxProvider';
import type { OneDriveBooksRoot, OneDriveConnectionConfig } from '../onedrive/config';
import type { WebDavConnectionConfig } from '../webdav/types';

export interface DropboxConnectionConfig {
  sourceId: string;
  providerType: 'dropbox';
  displayName: string;
  appKey: string;
  booksSubfolder: string;
  syncFolder: string;
  accountId?: string;
  accountLabel?: string;
  enabled: boolean;
  metadataCatalogEnabled?: boolean;
  lastConnectedAt?: number;
}

export type CloudConnectionConfig =
  | DropboxConnectionConfig
  | WebDavConnectionConfig
  | OneDriveConnectionConfig;

export interface ConnectionRegistryState {
  connections: CloudConnectionConfig[];
  activeSyncSourceId: string | null;
}

export interface PendingOAuthSession {
  sourceId: string;
  providerType: 'dropbox';
  createdAt: number;
  applyRemoteConfigIfEmpty?: boolean;
  /**
   * Config snapshot captured when the authorize request is created. The
   * connection is persisted only after the redirect callback exchanges the
   * code successfully. An aborted/blocked sign-in must not leave a zombie
   * entry in the connection list.
   */
  appKey?: string;
  displayName?: string;
  booksSubfolder?: string;
  isNewConnection?: boolean;
  state?: string;
  returnHash?: string;
}

export interface OAuthCallbackOutcome {
  handled: boolean;
  sourceId?: string;
  appliedCloudConfigSubfolder?: string;
  providerType?: 'onedrive' | 'dropbox';
  error?: string;
}

export interface ConnectionStoreOptions {
  storage?: DropboxKeyValueStorage;
  sessionStorage?: DropboxKeyValueStorage;
  /** Optional async hydration hook (e.g. async encrypted storage / remote config restore). */
  hydrate?: () => Promise<void>;
  providerFactoryOptions?: Pick<
    DropboxProviderOptions,
    'fetchFn' | 'tokenStorage' | 'pkceStorage' | 'onAuthorizeRedirect' | 'now'
  >;
}

export interface PendingOneDriveLogin {
  sourceId?: string;
  clientId: string;
  booksSubfolder: string;
  startedAt: number;
  booksRoot?: OneDriveBooksRoot;
  canWriteBooks?: boolean;
  displayName?: string;
  returnHash?: string;
}
