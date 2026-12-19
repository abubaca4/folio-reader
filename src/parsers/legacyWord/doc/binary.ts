export function wordView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function invalidDoc(): never {
  throw new Error('Invalid Word document structure');
}
