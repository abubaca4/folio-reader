import { getPlatform } from '@/platform';
import type { CustomAssetRecord } from '@/types/reader';
import { getCustomAsset, listCustomAssets, putCustomAsset } from './db';

export const CUSTOM_ASSET_SYNC_MAX_BYTES = 10 * 1024 * 1024;

const registeredFontSignatures = new Map<string, string>();
const loadedFontFaces = new Map<string, FontFace[]>();
const isFontPackage = (name: string) => /\.font\.zip$/i.test(name);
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
  const stem = fileName.replace(/\.(font\.zip|ttf|otf|woff2?)$/i, '').trim();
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
  if (isFontPackage(lower)) return 'application/zip';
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
    const faces = isFontPackage(asset.fileName)
      ? await loadFontPackageFaces(asset)
      : [await new FontFace(asset.name, asset.data ?? (await asset.blob.arrayBuffer())).load()];
    installFontFaces(asset.id, sig, faces);
    return true;
  } catch {
    return false;
  }
}

async function loadFontPackageFaces(asset: CustomAssetRecord) {
  const { readFontFamilyPackage } = await import('./fontFamilyPackage');
  const parts = await readFontFamilyPackage(asset.blob);
  if (typeof FontFace === 'undefined') return [];
  return Promise.all(parts.map(({ data, weight, style }) => new FontFace(asset.name, data, { weight, style }).load()));
}

function installFontFaces(assetId: string, sig: string, faces: FontFace[]): void {
  if (!faces.length || typeof document === 'undefined' || !document.fonts) return;
  unregisterFontAssetFromBrowser(assetId);
  for (const face of faces) document.fonts.add(face);
  loadedFontFaces.set(assetId, faces);
  registeredFontSignatures.set(assetId, sig);
}

export function unregisterFontAssetFromBrowser(assetId: string): void {
  registeredFontSignatures.delete(assetId);
  const faces = loadedFontFaces.get(assetId);
  if (faces && typeof document !== 'undefined' && document.fonts) {
    for (const face of faces) document.fonts.delete(face);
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
  const packageFile = isFontPackage(file.name);
  if (!packageFile && !/\.(ttf|otf|woff2?)$/i.test(file.name)) {
    throw new Error(`Unsupported font file: ${file.name}`);
  }
  if (packageFile && file.size > (await import('./fontFamilyPackage')).MAX_FONT_PACKAGE_BYTES) {
    throw new Error('Font package is too large');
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
  const packageFaces = packageFile ? await loadFontPackageFaces(record) : null;
  await putCustomAsset(record);
  if (packageFaces) installFontFaces(record.id, `${sha256}:${now}`, packageFaces);
  else await registerFontAssetInBrowser(record);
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
