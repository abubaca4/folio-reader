import { useCloudConnections } from '@/storage';

export type ModalViewMode = 'list' | 'add' | 'edit-webdav' | 'edit-dropbox' | 'edit-onedrive';
export type AddableProviderType = 'dropbox' | 'webdav' | 'onedrive';
export type ConnectionState = ReturnType<typeof useCloudConnections>[0];
export type ConnectionStore = ReturnType<typeof useCloudConnections>[1];
export type ConnectionConfig = ConnectionState['connections'][number];
export type DisconnectTarget = { sourceId: string; name: string };
export interface ProviderEditorOptions {
  connStore: ConnectionStore;
  setViewMode: (view: ModalViewMode) => void;
  setConnectError: (message: string | null) => void;
  emitToast: (message: string) => void;
}

export interface ConnectionFormEnvironment {
  connState: ConnectionState;
  connStore: ConnectionStore;
  emitToast: (message: string) => void;
  authStatusMap: Record<string, boolean>;
  showAppKeys: boolean;
}
