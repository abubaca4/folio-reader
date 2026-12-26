import { byteView, hasBytes } from './bytes';

interface BinarySignature {
  signature: string;
  minSize: number;
  format: string;
}

const signatures: readonly BinarySignature[] = [
  { signature: 'TPZ0', minSize: 8, format: 'Kindle Topaz (AZW1 / TPZ)' },
  { signature: '\xeaDRMION\xee', minSize: 12, format: 'Kindle KFX' },
  { signature: 'CONT\x02\x00', minSize: 18, format: 'Kindle KFX' },
  { signature: 'ITOLITLS', minSize: 40, format: 'Microsoft Reader (LIT)' },
  { signature: 'L\x00R\x00F\x00\x00\x00', minSize: 84, format: 'Sony BBeB (LRF / LRX)' },
  { signature: '\x1f\x8b\x08', minSize: 20, format: 'Gzip' },
  { signature: '\xfd7zXZ\x00', minSize: 24, format: 'XZ' },
  { signature: 'BZh', minSize: 14, format: 'Bzip2' },
];

export function detectBinary(header: Uint8Array, requireBinaryHeader: boolean) {
  const match = signatures.find(
    ({ signature, minSize }) =>
      header.length >= minSize &&
      hasBytes(header, signature) &&
      (signature !== 'BZh' || (header[3]! >= 0x31 && header[3]! <= 0x39))
  );
  if (match && requireBinaryHeader && /^[ -~]+$/.test(match.signature)) {
    // A printable magic prefix can also start a line of plain text.
    const hasBinaryControl = header.some(
      (byte) => byte === 0x7f || (byte < 0x20 && (byte < 0x09 || byte > 0x0d))
    );
    if (!hasBinaryControl) return undefined;
  }
  return match?.format;
}

function detectWrite(header: Uint8Array) {
  if (header.length < 128 || !hasBytes(header, '\xbe\x00\x00\x00\xab', 1)) return undefined;
  const blocks = byteView(header).getUint16(96, true);
  if (header[0] === 0x31 && !blocks) return 'Microsoft Word for DOS';
  if ((header[0] === 0x31 || header[0] === 0x32) && blocks) return 'Microsoft Write (WRI)';
  return undefined;
}

function detectLegacyOffice(header: Uint8Array) {
  if (header.length >= 32 && hasBytes(header, 'WordPro\x00')) return 'Lotus Word Pro (LWP)';
  if (
    hasBytes(header, '\x01\xfe') &&
    (header[20] === 0xd0 || header[20] === 0xc4) &&
    header[21] === 2
  )
    return 'Microsoft Works (WPS)';
  return detectWrite(header);
}

export function detectBinaryDocument(header: Uint8Array, size: number) {
  if (header.length < 16) return undefined;
  const view = byteView(header);
  if (hasBytes(header, 'ITSF')) {
    const version = view.getUint32(4, true);
    const headerSize = view.getUint32(8, true);
    if ((version === 2 || version === 3) && headerSize >= 0x58 && headerSize <= size)
      return 'Microsoft Compiled HTML Help (CHM)';
  }
  if (hasBytes(header, '\xffWPC') && header[8] === 1 && [0x0a, 0x2c].includes(header[9]!))
    return 'WordPerfect (WPD)';
  return detectLegacyOffice(header);
}
