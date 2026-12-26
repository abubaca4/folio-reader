import { hasBytes } from './bytes';

export function detectArchive(header: Uint8Array, suffix: string | undefined) {
  if (header.length >= 16 && hasBytes(header, 'Rar!\x1a\x07\x00'))
    return suffix === '.cbr' ? 'RAR / CBR' : 'RAR';
  if (header.length >= 15 && hasBytes(header, 'Rar!\x1a\x07\x01\x00'))
    return suffix === '.cbr' ? 'RAR / CBR' : 'RAR';
  if (header.length >= 32 && hasBytes(header, '7z\xbc\xaf\x27\x1c\x00'))
    return suffix === '.cb7' ? '7-Zip / CB7' : '7-Zip';
  if (
    header.length >= 512 &&
    (hasBytes(header, 'ustar\x0000', 257) || hasBytes(header, 'ustar  \x00', 257))
  )
    return suffix === '.cbt' ? 'TAR / CBT' : 'TAR';
  return undefined;
}
