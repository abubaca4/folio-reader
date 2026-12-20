import { getPersistedProgressIndex } from '@/storage/db';
import {
  computeSampledContentHash,
  findProgressTextEncoding,
  FULL_CONTENT_HASH_THRESHOLD_BYTES,
  type ProgressTextEncoding,
} from '@/sync/bookIdentity';
import type { BookMetadata } from '@/types/book';
import type { IngestRequest } from '../import/ingestRequest';

// Keep the normal sync identity. For large files also verify bytes outside
// the three samples without copying the entire book into the worker heap.
async function fingerprint(blob: Blob): Promise<string | undefined> {
  if (blob.size <= FULL_CONTENT_HASH_THRESHOLD_BYTES) return;
  const step = 1024 * 1024;
  const hashes = new Uint8Array(32 * Math.ceil(blob.size / step));
  for (let start = 0; start < blob.size; start += step) {
    const bytes = await blob.slice(start, start + step).arrayBuffer();
    hashes.set(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), 32 * (start / step));
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', hashes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function mostRecentChoice(existing?: BookMetadata, synced?: ProgressTextEncoding) {
  const local =
    existing?.textEncoding && existing.textEncodingUpdatedAt
      ? {
          textEncoding: existing.textEncoding,
          textEncodingUpdatedAt: existing.textEncodingUpdatedAt,
        }
      : undefined;
  if (local && local.textEncodingUpdatedAt > (synced?.textEncodingUpdatedAt ?? 0)) return local;
  return synced ?? local;
}

async function promptForEncoding(
  port: MessagePort,
  blob: Blob,
  fileName: string,
  editing: boolean,
  previousEncoding?: string
) {
  const { detectTextEncoding, TEXT_ENCODING_SAMPLE_BYTES } = await import('./textEncoding');
  const sample = new Uint8Array(await blob.slice(0, TEXT_ENCODING_SAMPLE_BYTES).arrayBuffer());
  const detected = (editing && previousEncoding) || detectTextEncoding(sample);
  const choice = await new Promise<string | null>((resolve) => {
    port.onmessage = (event) => resolve(event.data);
    port.postMessage({ detected, fileName, sample, editing }, [sample.buffer]);
  });
  if (!choice) throw new DOMException('Encoding selection cancelled', 'AbortError');
  return new TextDecoder(choice).encoding;
}

export async function chooseEncoding(
  req: IngestRequest,
  blob: Blob,
  fileName: string,
  existing?: BookMetadata
) {
  const contentHash = await computeSampledContentHash(blob);
  const textEncodingFingerprint = await fingerprint(blob);
  const identity = { contentHash, textEncodingFingerprint };
  const entries = await getPersistedProgressIndex();
  const same =
    existing?.contentHash === contentHash &&
    existing.textEncodingFingerprint === textEncodingFingerprint;
  const synced = findProgressTextEncoding(entries, contentHash, textEncodingFingerprint);
  const saved = mostRecentChoice(same ? existing : undefined, synced);
  const editing = req.encodingAction === 'edit';
  if (!editing && saved) return { ...identity, ...saved };
  if (req.requireSavedTextEncoding && !same) throw new Error('ManualBookOpenRequired');
  const port = req.encodingPort;
  if (!port) {
    // Older cached books have a decoder but no confirmation timestamp.
    return {
      ...identity,
      textEncoding: same || req.encodingAction === 'refresh' ? existing?.textEncoding : undefined,
    };
  }
  const textEncoding = await promptForEncoding(
    port,
    blob,
    fileName,
    editing,
    existing?.textEncoding
  );
  return {
    ...identity,
    textEncoding,
    textEncodingUpdatedAt: Math.max(Date.now(), (saved?.textEncodingUpdatedAt ?? 0) + 1),
  };
}
