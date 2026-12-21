import type { AssetRecord } from '@/types/book';
import { getAttr } from './attributes';

function decodeBase64(input: string): ArrayBuffer {
  const bin = atob(input);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function endsWithJpegMarker(chunks: readonly ArrayBuffer[]): boolean {
  if (!chunks.length) return false;
  const first = new Uint8Array(chunks[0]!);
  if (first[0] !== 0xff || first[1] !== 0xd8) return false;

  const tail = new Uint8Array(4);
  let offset = tail.length;
  for (let i = chunks.length - 1; i >= 0 && offset > 0; i--) {
    const bytes = new Uint8Array(chunks[i]!);
    const start = Math.max(0, bytes.length - offset);
    offset -= bytes.length - start;
    tail.set(bytes.subarray(start), offset);
  }
  return (
    (tail[2] === 0xff && tail[3] === 0xd9) ||
    (tail[0] === 0xff && tail[1] === 0xd9 && tail[2] === 0x0d && tail[3] === 0x0a)
  );
}

export class Fb2Binary {
  private carry = '';
  private readonly chunks: ArrayBuffer[] = [];
  private readonly assetId: string;
  private readonly mimeType: string;

  constructor(attrs: Record<string, string>) {
    this.assetId = getAttr(attrs, 'id') ?? '';
    this.mimeType = getAttr(attrs, 'content-type') ?? 'application/octet-stream';
  }

  write(text: string): void {
    const cleaned = this.carry + text.replace(/\s+/g, '');
    if (!cleaned) return;
    // Keep the terminal quartet until the binary closes. Padding in any
    // earlier quartet is invalid even if it fell at a previous chunk boundary.
    const usableLength = cleaned.length - ((cleaned.length - 1) % 4) - 1;
    const prefix = cleaned.slice(0, usableLength);
    if (prefix.includes('='))
      throw new DOMException('Invalid base64 padding', 'InvalidCharacterError');
    if (prefix) {
      const bytes = decodeBase64(prefix);
      if (this.assetId) this.chunks.push(bytes);
    }
    this.carry = cleaned.slice(usableLength);
  }

  finish(pathHash: string): AssetRecord | undefined {
    if (this.carry && !this.hasExtraneousJpegQuartet()) {
      this.chunks.push(decodeBase64(this.carry));
    }
    if (!this.assetId) return undefined;
    return {
      pathHash,
      assetId: this.assetId,
      mimeType: this.mimeType,
      blob: new Blob(this.chunks, { type: this.mimeType }),
    };
  }

  private hasExtraneousJpegQuartet(): boolean {
    return (
      this.mimeType.trim().toLowerCase() === 'image/jpeg' &&
      /^[A-Za-z0-9+/]===$/.test(this.carry) &&
      endsWithJpegMarker(this.chunks)
    );
  }
}
