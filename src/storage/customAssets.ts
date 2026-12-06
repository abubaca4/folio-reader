import { getPlatform } from '@/platform';
import type { CustomAssetRecord } from '@/types/reader';
import { getCustomAsset, listCustomAssets, putCustomAsset } from './db';

export const CUSTOM_ASSET_SYNC_MAX_BYTES = 10 * 1024 * 1024;

const registeredFontSignatures = new Map<string, string>();
const loadedFontFaces = new Map<string, FontFace>();
const customAssetsListeners = new Set<() => void>();

export function subscribeCustomAssetsChanged(listener: () => void): () => void {
  customAssetsListeners.add(listener);
  return () => {
    customAssetsListeners.delete(listener);
  };
}

export function notifyCustomAssetsChanged(): void {
  for (const listener of customAssetsListeners) {
    listener();
  }
}

export function sanitizeFontFamilyName(fileName: string): string {
  const stem = fileName.replace(/\.(ttf|otf|woff2?)$/i, '').trim();
  const cleaned = stem.replace(/[^a-zA-Z0-9\u0400-\u04FF _-]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || 'CustomFont';
}

export function sanitizeAssetIdSegment(fileName: string): string {
  const cleaned = fileName
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'asset';
}

export async function computeAssetSha256Hex(buffer: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  return getPlatform().compute.sha256Hex(bytes);
}

function guessAssetMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.woff')) return 'font/woff';
  if (lower.endsWith('.otf')) return 'font/otf';
  if (lower.endsWith('.ttf')) return 'font/ttf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

export async function registerFontAssetInBrowser(asset: CustomAssetRecord): Promise<boolean> {
  if (asset.kind !== 'font' || asset.deleted) return false;
  const sig = `${asset.sha256 ?? ''}:${asset.updatedAt ?? asset.addedAt}`;
  if (registeredFontSignatures.get(asset.id) === sig) return true;
  if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) {
    return false;
  }

  try {
    const prevFace = loadedFontFaces.get(asset.id);
    if (prevFace) {
      document.fonts.delete(prevFace);
      loadedFontFaces.delete(asset.id);
    }
    const buffer = asset.data ?? (await asset.blob.arrayBuffer());
    const face = new FontFace(asset.name, buffer);
    const loaded = await face.load();
    document.fonts.add(loaded);
    loadedFontFaces.set(asset.id, loaded);
    registeredFontSignatures.set(asset.id, sig);
    return true;
  } catch {
    return false;
  }
}

export function unregisterFontAssetFromBrowser(assetId: string): void {
  registeredFontSignatures.delete(assetId);
  const face = loadedFontFaces.get(assetId);
  if (face && typeof document !== 'undefined' && document.fonts) {
    try {
      document.fonts.delete(face);
    } catch {
      // Ignore font removal errors.
    }
  }
  loadedFontFaces.delete(assetId);
}

export async function registerAllStoredCustomFonts(): Promise<CustomAssetRecord[]> {
  const fonts = await listCustomAssets('font');
  for (const font of fonts) {
    await registerFontAssetInBrowser(font);
  }
  return fonts;
}

export async function importCustomFontFile(file: File): Promise<CustomAssetRecord> {
  if (!/\.(ttf|otf|woff2?)$/i.test(file.name)) {
    throw new Error(`Unsupported font file: ${file.name}`);
  }
  const familyName = sanitizeFontFamilyName(file.name);
  const buffer = await file.arrayBuffer();
  const sha256 = await computeAssetSha256Hex(buffer);
  const now = Date.now();
  const mime = file.type || guessAssetMime(file.name);
  const record: CustomAssetRecord = {
    id: `font-${sanitizeAssetIdSegment(file.name)}`,
    kind: 'font',
    name: familyName,
    fileName: file.name,
    mimeType: mime,
    blob: new Blob([buffer], { type: mime }),
    data: buffer,
    size: buffer.byteLength,
    sha256,
    addedAt: now,
    updatedAt: now,
    deleted: false,
  };
  await putCustomAsset(record);
  await registerFontAssetInBrowser(record);
  notifyCustomAssetsChanged();
  return record;
}

export async function importCustomBackgroundFile(file: File): Promise<CustomAssetRecord> {
  if (!/\.(jpe?g|png|webp)$/i.test(file.name)) {
    throw new Error(`Unsupported background image: ${file.name}`);
  }
  const mime = file.type || guessAssetMime(file.name);
  const data = await file.arrayBuffer();
  const sha256 = await computeAssetSha256Hex(data);
  const now = Date.now();
  const record: CustomAssetRecord = {
    id: `bg-${sanitizeAssetIdSegment(file.name)}`,
    kind: 'background',
    name: file.name.replace(/\.(jpe?g|png|webp)$/i, ''),
    fileName: file.name,
    mimeType: mime,
    blob: new Blob([data], { type: mime }),
    data,
    size: data.byteLength,
    sha256,
    addedAt: now,
    updatedAt: now,
    deleted: false,
  };
  await putCustomAsset(record);
  notifyCustomAssetsChanged();
  return record;
}

export async function createBackgroundObjectUrl(assetId: string): Promise<string | null> {
  const asset = await getCustomAsset(assetId);
  if (!asset || asset.kind !== 'background') return null;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  return URL.createObjectURL(asset.blob);
}
