import type { CustomAssetRecord } from '@/types/reader';
import { getCustomAsset, listCustomAssets, putCustomAsset } from './db';

const registeredFontIds = new Set<string>();

export function sanitizeFontFamilyName(fileName: string): string {
  const stem = fileName.replace(/\.(ttf|otf|woff2?)$/i, '').trim();
  const cleaned = stem.replace(/[^a-zA-Z0-9\u0400-\u04FF _-]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || 'CustomFont';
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
  if (asset.kind !== 'font') return false;
  if (registeredFontIds.has(asset.id)) return true;
  if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) {
    return false;
  }

  try {
    const buffer = asset.data ?? (await asset.blob.arrayBuffer());
    const face = new FontFace(asset.name, buffer);
    const loaded = await face.load();
    document.fonts.add(loaded);
    registeredFontIds.add(asset.id);
    return true;
  } catch {
    return false;
  }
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
  const mime = file.type || guessAssetMime(file.name);
  const record: CustomAssetRecord = {
    id: `font:${file.name}`,
    kind: 'font',
    name: familyName,
    fileName: file.name,
    mimeType: mime,
    blob: new Blob([buffer], { type: mime }),
    data: buffer,
    addedAt: Date.now(),
  };
  await putCustomAsset(record);
  await registerFontAssetInBrowser(record);
  return record;
}

export async function importCustomBackgroundFile(file: File): Promise<CustomAssetRecord> {
  if (!/\.(jpe?g|png|webp)$/i.test(file.name)) {
    throw new Error(`Unsupported background image: ${file.name}`);
  }
  const mime = file.type || guessAssetMime(file.name);
  const data = await file.arrayBuffer();
  const record: CustomAssetRecord = {
    id: `bg:${file.name}`,
    kind: 'background',
    name: file.name.replace(/\.(jpe?g|png|webp)$/i, ''),
    fileName: file.name,
    mimeType: mime,
    blob: new Blob([data], { type: mime }),
    data,
    addedAt: Date.now(),
  };
  await putCustomAsset(record);
  return record;
}

export async function createBackgroundObjectUrl(assetId: string): Promise<string | null> {
  const asset = await getCustomAsset(assetId);
  if (!asset || asset.kind !== 'background') return null;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  return URL.createObjectURL(asset.blob);
}
