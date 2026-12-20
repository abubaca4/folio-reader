import type { AssetRecord } from '@/types/book';
import { getAttr } from './attributes';

function decodeBase64Chunk(
  input: string,
  carry: string,
  flush: boolean
): { bytes: ArrayBuffer | null; nextCarry: string } {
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
  return { bytes: bytes.buffer, nextCarry };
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
    this.decode(text, false);
  }

  finish(pathHash: string): AssetRecord | undefined {
    this.decode('', true);
    if (!this.assetId) return undefined;
    return {
      pathHash,
      assetId: this.assetId,
      mimeType: this.mimeType,
      blob: new Blob(this.chunks, { type: this.mimeType }),
    };
  }

  private decode(text: string, flush: boolean): void {
    const { bytes, nextCarry } = decodeBase64Chunk(text, this.carry, flush);
    this.carry = nextCarry;
    if (bytes?.byteLength && this.assetId) this.chunks.push(bytes);
  }
}
