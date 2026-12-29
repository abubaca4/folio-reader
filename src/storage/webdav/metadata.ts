import { normalizeRelativePosixPath } from '@/storage/providers';

function decodeUriSegmentSafe(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function decodePathname(rawPathname: string): string {
  const trimmed = rawPathname.replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed
    .split('/')
    .map((seg) => decodeUriSegmentSafe(seg))
    .join('/');
}

export function encodeRelativeSegments(relPosixPath: string): string {
  const norm = normalizeRelativePosixPath(relPosixPath);
  if (!norm) return '';
  return norm
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function normalizeEtag(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^W\//i, '').replace(/^"|"$/g, '').trim();
  return trimmed || undefined;
}

export function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : 0;
}

export function normalizeDecodedCollectionPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed || '/';
}

export function parseSizeBytes(raw: string | null | undefined): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}
