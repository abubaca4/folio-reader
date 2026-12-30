import { CFB_SIGNATURE } from '../legacyWord/doc/compoundFile';
import { detectArchive } from './archives';
import { detectBinary, detectBinaryDocument } from './binary';
import { hasBytes, readRange } from './bytes';
import { diagnosticSuffix } from './extensions';
import { detectPalm } from './palm';
import { detectTextDocument } from './text';
import { canReadFlatWord, detectEarlyWord } from './word';

const HEADER_BYTES = 4096;

/** Return a trusted display name only when the file contains a recognized signature. */
export async function detectUnsupportedFormat(
  blob: Blob,
  fileName: string,
  { allowTextDocuments = true } = {}
): Promise<string | undefined> {
  try {
    const header = await readRange(blob, 0, HEADER_BYTES);
    const allowDoc = /\.doc$/i.test(fileName);
    if (hasBytes(header, CFB_SIGNATURE)) {
      const { detectCompound } = await import('./compound');
      return await detectCompound(blob, header, allowDoc);
    }
    const suffix = diagnosticSuffix(fileName);
    if (hasBytes(header, 'PK\x03\x04') || hasBytes(header, 'PK\x05\x06')) {
      const { detectZip } = await import('./zip');
      return await detectZip(blob, suffix, /\.fb3$/i.test(fileName));
    }
    const word = detectEarlyWord(header);
    if (word) return allowDoc && canReadFlatWord(header, blob.size) ? undefined : word;
    return (
      detectBinary(header, !allowTextDocuments) ??
      detectBinaryDocument(header, blob.size) ??
      detectArchive(header, suffix) ??
      (await detectPalm(blob, header)) ??
      (allowTextDocuments ? detectTextDocument(header) : undefined)
    );
  } catch {
    // Detection is best effort. Leave malformed and unreadable files to the caller.
    return undefined;
  }
}
