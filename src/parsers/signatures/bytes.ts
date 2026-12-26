export function hasBytes(bytes: Uint8Array, signature: string | readonly number[], offset = 0) {
  for (let index = 0; index < signature.length; index++) {
    const expected = typeof signature === 'string' ? signature.charCodeAt(index) : signature[index];
    if (bytes[offset + index] !== expected) return false;
  }
  return true;
}

export async function readRange(blob: Blob, start: number, length: number) {
  return new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
}

export function byteView(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
