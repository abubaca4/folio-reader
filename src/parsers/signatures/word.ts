import { flatWordVersion, readFlatWordFib } from '../legacyWord/doc/flatWordHeader';
import { word6Version } from '../legacyWord/doc/word6/word6Header';
import { byteView } from './bytes';

export function canReadFlatWord(header: Uint8Array, size: number): boolean {
  const flat = readFlatWordFib(header, size);
  return !!flat && !('error' in flat);
}

/** Match documented wIdent/nFib combinations in a File Information Block. */
export function detectEarlyWord(bytes: Uint8Array) {
  if (bytes.length < 32) return undefined;
  const view = byteView(bytes);
  const identifier = view.getUint16(0, true);
  const version = view.getUint16(2, true);
  const flatVersion = flatWordVersion(identifier, version);
  if (flatVersion) return flatVersion;
  // Early Macintosh FIBs use big-endian fields.
  if (view.getUint32(0) === 0xfe370023) return 'Microsoft Word 5.0 for Macintosh';
  switch (word6Version(bytes)) {
    case 0x65:
    case 0x66:
      return 'Microsoft Word 6.0';
    case 0x67:
      return 'Microsoft Word 6.0 for Macintosh';
    case 0x68:
      return 'Microsoft Word 6/95';
    case 0x69:
      return 'Microsoft Word 95';
  }
  return undefined;
}
