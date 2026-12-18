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
  const cleaned = stem
    .replace(/[^a-zA-Z0-9\u0400-\u04FF _-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'CustomFont';
}

/**
 * Some sfnt fonts ship `maxp.maxZones = 0`, which makes Firefox log
 * "maxp: Bad maxZones: 0" for every face load (rendering still works).
 * For plain TTF/OTTO data, patch that one field to 1 in a copy; anything
 * unrecognized (WOFF/WOFF2, truncated, no maxp) is returned unchanged.
 */
export function sanitizeSfntMaxZones(data: ArrayBuffer | Uint8Array): ArrayBuffer {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const unchanged = (): ArrayBuffer =>
    data instanceof Uint8Array
      ? (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
      : data;
  if (bytes.byteLength < 28) return unchanged();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfntVersion = view.getUint32(0);
  const isSfnt =
    sfntVersion === 0x00010000 || // TrueType
    sfntVersion === 0x4f54544f || // OTTO (CFF)
    sfntVersion === 0x74727565 || // 'true'
    sfntVersion === 0x74797031; // 'typ1'
  if (!isSfnt) return unchanged();
  const numTables = view.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const record = 12 + i * 16;
    if (record + 16 > bytes.byteLength) return unchanged();
    const tag = String.fromCharCode(
      bytes[record]!,
      bytes[record + 1]!,
      bytes[record + 2]!,
      bytes[record + 3]!
    );
    if (tag !== 'maxp') continue;
    const offset = view.getUint32(record + 8);
    const length = view.getUint32(record + 12);
    if (length < 16 || offset + 16 > bytes.byteLength) return unchanged();
    if (view.getUint16(offset + 14) !== 0) return unchanged();
    const copy = bytes.slice();
    new DataView(copy.buffer).setUint16(offset + 14, 1);
    return copy.buffer as ArrayBuffer;
  }
  return unchanged();
}

export function sanitizeAssetIdSegment(fileName: string): string {
  const cleaned = fileName
    .trim()
    // oxlint-disable-next-line no-control-regex -- Strip unsafe filename controls.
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
      : [
          await new FontFace(
            asset.name,
            sanitizeSfntMaxZones(asset.data ?? (await asset.blob.arrayBuffer())),
            { display: 'swap' }
          ).load(),
        ];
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
  return Promise.all(
    parts.map(({ data, weight, style }) =>
      new FontFace(asset.name, sanitizeSfntMaxZones(data), {
        weight,
        style,
        display: 'swap',
      }).load()
    )
  );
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
