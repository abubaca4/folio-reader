import type { AssetRecord } from '@/types/book';
import { getAttr } from './attributes';

function copyBytes(bin: string): ArrayBuffer {
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function decodePartial(input: string): string {
  // A lone sextet cannot produce a byte. A pair or triple can be decoded unpadded.
  return atob(input.length % 4 === 1 ? input.slice(0, -1) : input);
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
    if (!this.assetId) return;
    const cleaned = this.carry + text.replace(/[^A-Za-z0-9+/=]+/g, '');
    let bytes = '';
    let start = 0;
    // Padding ends a run. Resume decoding if another run follows malformed
    // or excess padding, even when the separator spans chunks.
    for (const match of cleaned.matchAll(/=+/g)) {
      bytes += decodePartial(cleaned.slice(start, match.index));
      start = match.index + match[0].length;
    }
    const end = cleaned.length - ((cleaned.length - start) % 4);
    if (end > start) bytes += atob(cleaned.slice(start, end));
    this.carry = cleaned.slice(end);
    if (bytes) this.chunks.push(copyBytes(bytes));
  }

  finish(pathHash: string): AssetRecord | undefined {
    if (!this.assetId) return undefined;
    if (this.carry.length > 1) this.chunks.push(copyBytes(atob(this.carry)));
    return {
      pathHash,
      assetId: this.assetId,
      mimeType: this.mimeType,
      blob: new Blob(this.chunks, { type: this.mimeType }),
    };
  }
}
