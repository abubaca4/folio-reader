export const DEFAULT_ONEDRIVE_CLIENT_ID = (import.meta.env?.VITE_ONEDRIVE_CLIENT_ID ?? '').trim();

export type OneDriveBooksRoot = 'app' | 'drive';

export interface OneDriveConnectionConfig {
  sourceId: string;
  providerType: 'onedrive';
  displayName: string;
  clientId: string;
  booksSubfolder: string;
  booksRoot?: OneDriveBooksRoot;
  accountId: string;
  canWriteBooks?: boolean;
  enabled: boolean;
  metadataCatalogEnabled?: boolean;
}

export const isOneDriveClientId = (value: unknown): boolean =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

export function getOneDriveAuthErrorCodes(error: unknown) {
  if (!(error instanceof Error)) return {};
  const microsoftCode = /\bAADSTS\d{1,10}\b/.exec(error.message)?.[0];
  const code = 'errorCode' in error ? error.errorCode : undefined;
  const msalCode =
    typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : undefined;
  return { microsoftCode, msalCode };
}
