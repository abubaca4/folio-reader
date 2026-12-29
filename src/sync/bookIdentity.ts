import { historyArchiveMember, createHistoryAccountResolver } from './historySource';
import { parseSourceUri, stripSourceUriPrefix } from '@/storage/providers';
import type { BookmarkItem, ReadingAnchor } from '@/types/book';

export const FULL_CONTENT_HASH_THRESHOLD_BYTES = 256 * 1024;
export const SAMPLED_HASH_CHUNK_BYTES = 64 * 1024;

export interface ProgressIndexEntry {
  bookId: string;
  contentHash: string;
  pathSuffix: string;
  fileName: string;
  /** Canonical origin URI: `<accountOrLabel>@<providerType>:/<relativePath>` or `<providerType>:/<relativePath>` */
  sourceUri?: string;
  /** Optional source ID (`<providerType>:<id>`) for direct multi-account routing */
  sourceId?: string;
  /** Provider-computed content hashes (e.g. `{ dropbox: '...' }` or `{ 'dropbox:main': '...' }`) */
  providerHashes?: Record<string, string>;
  format?: string;
  /** Explicitly confirmed decoder for this TXT content hash. */
  textEncoding?: string;
  textEncodingUpdatedAt?: number;
  /** Verifies TXT bytes beyond the content hash samples for large files. */
  textEncodingFingerprint?: string;
  archiveInnerPath?: string;
  fileSize?: number;
  title?: string;
  author?: string;
  /** Reading progress percent (0.00 - 100.00) */
  p: number;
  /** Latest history activity UTC timestamp (ms), retained for legacy clients. */
  t: number;
  /** Latest user open UTC timestamp (ms). Older history entries fall back to t. */
  lastOpenedAt?: number;
  /** Composite reading position anchor */
  anchor?: ReadingAnchor;
  /** Bookmarks saved by the user */
  bookmarks?: BookmarkItem[];
  bookmarkTombstones?: Record<string, number>;
  /** Reading-state timestamp, independent of the last user open. */
  stateUpdatedAt?: number;
  /** Per-book typographic / layout overrides */
  perBookOverrides?: Record<string, unknown>;
}

export function getProgressLastOpenedAt(entry: ProgressIndexEntry): number {
  return entry.lastOpenedAt ?? entry.t;
}

export interface BookIdentityQuery {
  contentHash?: string;
  providerHash?: string;
  /** Optional provider type or scoped source key (e.g. `'dropbox'` or `'dropbox:main'`) */
  providerHashKey?: string;
  /** Accepts either a canonical `sourceUri` (`user@dropbox:/books/Dune.epub`) or a relative POSIX path */
  pathOrUri?: string;
  fileName?: string;
  /** Scope metadata and provider-hash fallbacks to this member of an archive. */
  archiveInnerPath?: string;
  fileSize?: number;
  title?: string;
  author?: string;
}

type BookIdentityMatchTier = 'contentHash' | 'providerHash' | 'pathSuffix' | 'fileName';

export interface BookIdentityMatchResult {
  entry: ProgressIndexEntry;
  tier: BookIdentityMatchTier;
  matchedSegments?: number;
}

export interface ProgressTextEncoding {
  textEncoding: string;
  textEncodingUpdatedAt: number;
}

function matchesTextEncoding(
  entry: ProgressIndexEntry,
  hash: string,
  textEncodingFingerprint: string | undefined,
  minimumTime: number
): entry is ProgressIndexEntry & ProgressTextEncoding {
  const { format, textEncoding, textEncodingUpdatedAt } = entry;
  return !(
    format !== 'txt' ||
    typeof entry.contentHash !== 'string' ||
    entry.contentHash.toLowerCase() !== hash ||
    entry.textEncodingFingerprint !== textEncodingFingerprint ||
    typeof textEncoding !== 'string' ||
    typeof textEncodingUpdatedAt !== 'number' ||
    !Number.isFinite(textEncodingUpdatedAt) ||
    textEncodingUpdatedAt <= 0 ||
    textEncodingUpdatedAt < minimumTime
  );
}

export function findProgressTextEncoding(
  entries: readonly ProgressIndexEntry[],
  contentHash: string | undefined,
  textEncodingFingerprint?: string
): ProgressTextEncoding | undefined {
  if (!contentHash) return undefined;
  const hash = contentHash.toLowerCase();
  let best: ProgressTextEncoding | undefined;
  for (const entry of entries) {
    if (
      !matchesTextEncoding(entry, hash, textEncodingFingerprint, best?.textEncodingUpdatedAt ?? 0)
    )
      continue;
    const { textEncoding, textEncodingUpdatedAt } = entry;
    try {
      const encoding = new TextDecoder(textEncoding).encoding;
      if (
        !best ||
        textEncodingUpdatedAt > best.textEncodingUpdatedAt ||
        encoding > best.textEncoding
      ) {
        best = { textEncoding: encoding, textEncodingUpdatedAt };
      }
    } catch {
      // Older or malformed remote entries may contain an unsupported decoder label.
    }
  }
  return best;
}

export function mergeProgressMetadata(preferred: ProgressIndexEntry, other: ProgressIndexEntry) {
  const identity = preferred.contentHash ? preferred : other;
  const textEncodingFingerprint =
    identity.textEncodingFingerprint ??
    (preferred.contentHash === other.contentHash ? other.textEncodingFingerprint : undefined);
  const choice = findProgressTextEncoding(
    [preferred, other],
    identity.contentHash,
    textEncodingFingerprint
  );
  return {
    lastOpenedAt: Math.max(getProgressLastOpenedAt(preferred), getProgressLastOpenedAt(other)),
    textEncoding: choice?.textEncoding,
    textEncodingUpdatedAt: choice?.textEncodingUpdatedAt,
    textEncodingFingerprint,
  };
}

function bytesToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto subtle.digest is required to compute contentHash');
  }
  // Copy into a clean ArrayBuffer-backed view so strict TS accepts BufferSource regardless of SharedArrayBuffer typing.
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return bytesToHex(digest);
}

/**
 * Compute fast sampled book `contentHash` (lowercase hex SHA-256):
 * - Files `<= 256 KB`: full SHA-256 of the entire byte content.
 * - Files `> 256 KB`: SHA-256 of `uint64_le(fileSize) + first 64 KB + middle 64 KB + last 64 KB`.
 * When passed a `Blob`/`File`, reads only those 192 KB slices from OPFS/disk instead of the entire file.
 */
export async function computeSampledContentHash(
  input: Blob | ArrayBuffer | Uint8Array
): Promise<string> {
  if (input instanceof Uint8Array) {
    return computeSampledHashFromSliceReader(input.byteLength, async (start, end) =>
      input.subarray(start, end)
    );
  }
  if (input instanceof ArrayBuffer) {
    const view = new Uint8Array(input);
    return computeSampledHashFromSliceReader(view.byteLength, async (start, end) =>
      view.subarray(start, end)
    );
  }
  return computeSampledHashFromSliceReader(input.size, async (start, end) => {
    const buf = await input.slice(start, end).arrayBuffer();
    return new Uint8Array(buf);
  });
}

export async function computeSampledHashFromSliceReader(
  totalBytes: number,
  readSlice: (start: number, end: number) => Promise<Uint8Array>
): Promise<string> {
  const safeSize = Math.max(0, Math.floor(totalBytes));
  if (safeSize <= FULL_CONTENT_HASH_THRESHOLD_BYTES) {
    const full = await readSlice(0, safeSize);
    return sha256Hex(full);
  }

  const chunk = SAMPLED_HASH_CHUNK_BYTES;
  const midStart = Math.floor((safeSize - chunk) / 2);
  const tailStart = safeSize - chunk;

  const [head, mid, tail] = await Promise.all([
    readSlice(0, chunk),
    readSlice(midStart, midStart + chunk),
    readSlice(tailStart, safeSize),
  ]);

  const combined = new Uint8Array(8 + head.byteLength + mid.byteLength + tail.byteLength);
  const headerView = new DataView(combined.buffer);
  headerView.setBigUint64(0, BigInt(safeSize), true);
  let offset = 8;
  combined.set(head, offset);
  offset += head.byteLength;
  combined.set(mid, offset);
  offset += mid.byteLength;
  combined.set(tail, offset);

  return sha256Hex(combined);
}

/**
 * Strip any `<account>@<provider>:/` prefix and normalize to lowercase POSIX path
 * suitable for `ProgressIndexEntry.pathSuffix`.
 */
export function normalizePathSuffix(pathOrUri: string): string {
  return stripSourceUriPrefix(pathOrUri).toLowerCase();
}

/**
 * Extract lowercase filename from a path, `sourceUri`, or `archive.zip::inner.fb2` identifier.
 */
export function normalizeFileName(pathOrUri: string): string {
  const stripped = normalizePathSuffix(pathOrUri);
  if (!stripped) return '';
  const archiveSep = stripped.lastIndexOf('::');
  const effective = archiveSep >= 0 ? stripped.slice(archiveSep + 2) : stripped;
  const lastSlash = effective.lastIndexOf('/');
  return lastSlash >= 0 ? effective.slice(lastSlash + 1) : effective;
}

function splitPathSegments(normalizedPath: string): string[] {
  if (!normalizedPath) return [];
  // Treat `archive.zip::inner.fb2` as distinct archive + inner segments so multi-book entries retain >=2 segments when nested or archived.
  return normalizedPath
    .split('/')
    .flatMap((seg) => seg.split('::'))
    .filter(Boolean);
}

function commonTrailingSegments(a: string[], b: string[]): number {
  let count = 0;
  let ia = a.length - 1;
  let ib = b.length - 1;
  while (ia >= 0 && ib >= 0 && a[ia] === b[ib]) {
    count += 1;
    ia -= 1;
    ib -= 1;
  }
  return count;
}

function normalizeMetaText(value?: string): string {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textsMatchLoosely(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  const tokensA = new Set(a.split(' ').filter((tok) => tok.length >= 2));
  const tokensB = new Set(b.split(' ').filter((tok) => tok.length >= 2));
  if (tokensA.size === 0 || tokensB.size === 0) return false;
  let overlap = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) overlap += 1;
  }
  const minSize = Math.min(tokensA.size, tokensB.size);
  return overlap / minSize >= 0.6;
}

type MetaVerdict = 'strong' | 'partial' | 'neutral' | 'conflict';

function evaluateMetadata(
  queryTitle?: string,
  queryAuthor?: string,
  entryTitle?: string,
  entryAuthor?: string
): { verdict: MetaVerdict; score: number } {
  const qt = normalizeMetaText(queryTitle);
  const qa = normalizeMetaText(queryAuthor);
  const et = normalizeMetaText(entryTitle);
  const ea = normalizeMetaText(entryAuthor);

  const hasBothTitle = qt.length > 0 && et.length > 0;
  const hasBothAuthor = qa.length > 0 && ea.length > 0;

  if (!hasBothTitle && !hasBothAuthor) {
    return { verdict: 'neutral', score: 0 };
  }

  const titleMatch = hasBothTitle ? textsMatchLoosely(qt, et) : null;
  const authorMatch = hasBothAuthor ? textsMatchLoosely(qa, ea) : null;

  if (titleMatch === true && authorMatch === true) {
    return { verdict: 'strong', score: 3 };
  }
  if (
    (titleMatch === true && authorMatch === null) ||
    (authorMatch === true && titleMatch === null)
  ) {
    return { verdict: 'partial', score: 2 };
  }
  if (titleMatch === true || authorMatch === true) {
    return { verdict: 'partial', score: 1 };
  }
  return { verdict: 'conflict', score: -2 };
}

function resolveProviderHashMatch(entry: ProgressIndexEntry, query: BookIdentityQuery): boolean {
  const qHash = query.providerHash?.trim().toLowerCase();
  if (!qHash || !entry.providerHashes) return false;

  const entries = Object.entries(entry.providerHashes).map(
    ([k, v]) => [k.trim().toLowerCase(), v.trim().toLowerCase()] as const
  );
  if (entries.length === 0) return false;

  const qKey = query.providerHashKey?.trim().toLowerCase();
  if (!qKey) {
    return entries.some(([, hash]) => hash === qHash);
  }

  // Exact key match (e.g. 'dropbox:main' or 'dropbox')
  for (const [k, hash] of entries) {
    if (k === qKey && hash === qHash) return true;
  }

  // Extract provider type from composite keys like 'dropbox:main' or 'user@dropbox'
  let providerPrefix = qKey;
  const atIdx = qKey.lastIndexOf('@');
  if (atIdx >= 0) {
    providerPrefix = qKey.slice(atIdx + 1);
  }
  const colonIdx = providerPrefix.indexOf(':');
  if (colonIdx >= 0) {
    providerPrefix = providerPrefix.slice(0, colonIdx);
  }

  return entries.some(([k, hash]) => {
    if (hash !== qHash) return false;
    return (
      k === providerPrefix || k.startsWith(`${providerPrefix}:`) || k.endsWith(`@${providerPrefix}`)
    );
  });
}

function latestMatchingEntry(
  entries: readonly ProgressIndexEntry[],
  matches: (entry: ProgressIndexEntry) => boolean
): ProgressIndexEntry | undefined {
  let best: ProgressIndexEntry | undefined;
  for (const entry of entries) {
    if (matches(entry) && (!best || entry.t > best.t)) best = entry;
  }
  return best;
}

function sourceCandidates(entries: readonly ProgressIndexEntry[], query: BookIdentityQuery) {
  const source = query.pathOrUri ? parseSourceUri(query.pathOrUri) : null;
  const member = query.archiveInnerPath;
  const candidates = member
    ? entries.filter((entry) => historyArchiveMember(entry) === member)
    : entries;
  if (source?.providerType !== 'webdav' || !source.accountLabel) return candidates;

  const account = createHistoryAccountResolver([...candidates, source]);
  return candidates.filter((entry) => {
    const other = entry.sourceUri ? parseSourceUri(entry.sourceUri) : null;
    return (
      other?.providerType !== 'webdav' || account(entry.sourceUri) === account(source.sourceUri)
    );
  });
}

function matchPathSuffix(
  entries: readonly ProgressIndexEntry[],
  query: BookIdentityQuery,
  querySegments: string[]
): BookIdentityMatchResult | null {
  if (querySegments.length < 2) return null;
  let best: { entry: ProgressIndexEntry; matchedSegments: number; metaScore: number } | undefined;
  for (const entry of entries) {
    const entryPath = normalizePathSuffix(entry.pathSuffix || entry.sourceUri || entry.fileName);
    const common = commonTrailingSegments(querySegments, splitPathSegments(entryPath));
    if (common < 2) continue;
    const meta = evaluateMetadata(query.title, query.author, entry.title, entry.author);
    if (meta.verdict === 'conflict') continue;
    if (
      !best ||
      common > best.matchedSegments ||
      (common === best.matchedSegments && meta.score > best.metaScore) ||
      (common === best.matchedSegments && meta.score === best.metaScore && entry.t > best.entry.t)
    ) {
      best = { entry, matchedSegments: common, metaScore: meta.score };
    }
  }
  return best
    ? { entry: best.entry, tier: 'pathSuffix', matchedSegments: best.matchedSegments }
    : null;
}

function matchingSizeBonus(querySize?: number, entrySize?: number): number {
  return querySize !== undefined && querySize > 0 && querySize === entrySize ? 2 : 0;
}

function matchFileName(
  entries: readonly ProgressIndexEntry[],
  query: BookIdentityQuery,
  normalizedQueryPath: string
): BookIdentityMatchResult | null {
  const name = normalizeFileName(query.fileName || normalizedQueryPath);
  if (!name) return null;
  let best: { entry: ProgressIndexEntry; score: number } | undefined;
  for (const entry of entries) {
    const entryFileName = normalizeFileName(
      entry.fileName || entry.pathSuffix || entry.sourceUri || ''
    );
    if (entryFileName !== name) continue;
    const meta = evaluateMetadata(query.title, query.author, entry.title, entry.author);
    // Reject conflicting metadata to protect generic filenames like `book.fb2`.
    if (meta.verdict === 'conflict') continue;
    const score = meta.score + matchingSizeBonus(query.fileSize, entry.fileSize);
    if (!best || score > best.score || (score === best.score && entry.t > best.entry.t)) {
      best = { entry, score };
    }
  }
  return best ? { entry: best.entry, tier: 'fileName' } : null;
}

/**
 * Prefer the newest exact content hash, then the newest provider hash, then the
 * longest matching path suffix, then filename. Use metadata to reject conflicting
 * paths and filenames.
 */
export function matchBookIdentity(
  entries: readonly ProgressIndexEntry[],
  query: BookIdentityQuery
): BookIdentityMatchResult | null {
  if (entries.length === 0) return null;

  // Legacy ZIP records can share the container hash across different books.
  const member = query.archiveInnerPath;
  if (member)
    entries = entries.filter((entry) => {
      const other = historyArchiveMember(entry);
      return other === undefined || other === member;
    });

  const contentHash = query.contentHash?.trim().toLowerCase();
  if (contentHash) {
    const entry = latestMatchingEntry(
      entries,
      (e) => e.contentHash.trim().toLowerCase() === contentHash
    );
    if (entry) return { entry, tier: 'contentHash' };
  }

  const candidates = sourceCandidates(entries, query);
  if (query.providerHash?.trim()) {
    const entry = latestMatchingEntry(candidates, (e) => resolveProviderHashMatch(e, query));
    if (entry) return { entry, tier: 'providerHash' };
  }

  const path = query.pathOrUri ? normalizePathSuffix(query.pathOrUri) : '';
  return (
    matchPathSuffix(candidates, query, splitPathSegments(path)) ??
    matchFileName(candidates, query, path)
  );
}

/**
 * Convenience helper for Cloud Directory Preview (no downloaded bytes yet):
 * resolves `%` / last-read status from `providerHash` -> `pathSuffix` -> `fileName`.
 */
export function matchRemoteEntryProgress(
  entries: readonly ProgressIndexEntry[],
  params: {
    relativePath: string;
    name: string;
    size?: number;
    providerHash?: string;
    providerHashKey?: string;
  }
): BookIdentityMatchResult | null {
  return matchBookIdentity(entries, {
    providerHash: params.providerHash,
    providerHashKey: params.providerHashKey,
    pathOrUri: params.relativePath,
    fileName: params.name,
    fileSize: params.size,
  });
}
