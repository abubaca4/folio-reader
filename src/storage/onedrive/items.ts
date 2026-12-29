import type { CloudFileEntry } from '@/storage/providers';
import { DRIVE, error } from './graph';

export const ITEM_FIELDS = 'id,name,size,lastModifiedDateTime,eTag,file,folder,remoteItem';
export const DOWNLOAD_URL = '@microsoft.graph.downloadUrl';

export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  eTag?: string;
  file?: object;
  folder?: object;
  remoteItem?: object;
  [DOWNLOAD_URL]?: string;
}

export function validateBookName(name: string): void {
  // oxlint-disable-next-line no-control-regex -- Reject control bytes in OneDrive names.
  if (name !== name.trim() || /["*<>?|\x00-\x1f\x7f]/.test(name)) throw error('INVALID_PATH');
  encodeSegment(name);
}

export function bookWriteParts(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  parts.forEach(validateBookName);
  return parts;
}

export function encodeSegment(segment: string): string {
  // Colons delimit Graph path expressions and are not valid OneDrive file names.
  if (!segment || segment === '.' || segment === '..' || /[:/\\]/.test(segment)) {
    throw error('INVALID_PATH');
  }
  return encodeURIComponent(segment);
}

export function itemPath(base: string, path: string): string {
  return path ? `${base}:/${path.split('/').map(encodeSegment).join('/')}` : base;
}

export function itemUrl(id: string): string {
  return `${DRIVE}/items/${encodeSegment(id)}`;
}

export function modifiedTime(item: DriveItem): number | undefined {
  const time = Date.parse(item.lastModifiedDateTime ?? '');
  return Number.isFinite(time) ? time : undefined;
}

export function fileSize(item: DriveItem): number | undefined {
  return typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0
    ? item.size
    : undefined;
}

export function toEntry(item: DriveItem, parent: string): CloudFileEntry {
  return {
    id: item.id,
    name: item.name,
    relativePath: parent ? `${parent}/${item.name}` : item.name,
    isFolder: Boolean(item.folder),
    size: fileSize(item) ?? 0,
    mtime: modifiedTime(item) ?? 0,
    eTag: item.eTag,
  };
}
