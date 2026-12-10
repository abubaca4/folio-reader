export const DEFAULT_ONEDRIVE_CLIENT_ID = (import.meta.env?.VITE_ONEDRIVE_CLIENT_ID ?? '').trim();

export interface OneDriveConnectionConfig {
  sourceId: string;
  providerType: 'onedrive';
  displayName: string;
  clientId: string;
  booksSubfolder: string;
  accountId: string;
  enabled: boolean;
  metadataCatalogEnabled?: false;
}

export const isOneDriveClientId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
