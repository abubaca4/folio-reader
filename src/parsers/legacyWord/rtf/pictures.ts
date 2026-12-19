import { rasterType, type WordImage } from '../wordBlocks';
import { hexDigit } from './controls';

const PICTURE_LIMIT = 32 * 1024 * 1024;

export class RtfPicture {
  type?: string;
  private parts: Uint8Array<ArrayBuffer>[] = [];
  private bytes: number[] = [];
  private length = 0;
  private halfByte?: number;
  private invalid = false;

  constructor(private readonly offset: number) {}

  applyControl(word: string): void {
    if (word === 'pngblip') this.type = 'image/png';
    if (word === 'jpegblip') this.type = 'image/jpeg';
  }

  readHexByte(byte: number): void {
    if (this.invalid || byte === 32 || byte === 9) return;
    const digit = hexDigit(byte);
    if (digit < 0) this.invalid = true;
    else if (this.halfByte === undefined) this.halfByte = digit;
    else {
      this.pushByte(this.halfByte * 16 + digit);
      this.halfByte = undefined;
    }
  }

  readBinary(bytes: Uint8Array): void {
    for (let index = 0; index < bytes.length && !this.invalid; index++) {
      this.pushByte(bytes[index]!);
    }
  }

  private pushByte(byte: number): void {
    if (++this.length > PICTURE_LIMIT) {
      this.invalid = true;
      this.parts.length = 0;
      this.bytes.length = 0;
      return;
    }
    this.bytes.push(byte);
    if (this.bytes.length === 8192) this.flushBytes();
  }

  private flushBytes(): void {
    if (!this.bytes.length) return;
    this.parts.push(Uint8Array.from(this.bytes));
    this.bytes.length = 0;
  }

  finish(): WordImage | undefined {
    if (this.invalid || this.halfByte !== undefined || !this.type) return undefined;
    this.flushBytes();
    if (rasterType(this.parts[0] ?? new Uint8Array()) !== this.type) return undefined;
    return {
      kind: 'image',
      assetId: `rtf-picture-${this.offset}`,
      blob: new Blob(this.parts, { type: this.type }),
    };
  }
}
