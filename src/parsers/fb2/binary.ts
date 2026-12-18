export function decodeBase64Chunk(
  input: string,
  carry: string,
  flush: boolean
): { bytes: Uint8Array | null; nextCarry: string } {
  const cleaned = (carry + input).replace(/\s+/g, '');
  if (!cleaned) {
    return { bytes: null, nextCarry: '' };
  }
  let usableLen: number;
  let nextCarry = '';
  if (flush) {
    usableLen = cleaned.length;
  } else {
    usableLen = cleaned.length - (cleaned.length % 4);
    nextCarry = cleaned.slice(usableLen);
  }
  if (usableLen === 0) {
    return { bytes: null, nextCarry };
  }
  const slice = cleaned.slice(0, usableLen);
  const bin = atob(slice);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return { bytes, nextCarry };
}
