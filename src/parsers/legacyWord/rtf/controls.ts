export interface ControlWord {
  word: string;
  parameter?: number;
  offset: number;
}

export function isDigit(byte: number): boolean {
  return byte >= 48 && byte <= 57;
}

function isLetter(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122);
}

export function hexDigit(byte: number): number {
  if (isDigit(byte)) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

export class RtfInput {
  position = 0;

  constructor(readonly bytes: Uint8Array) {}

  readByte(): number {
    return this.bytes[this.position++]!;
  }

  readControlWord(): ControlWord | undefined {
    const offset = this.position;
    if (!isLetter(this.bytes[offset]!)) return undefined;
    while (isLetter(this.bytes[this.position]!)) this.position++;
    const length = this.position - offset;
    const word =
      length <= 32 ? String.fromCharCode(...this.bytes.subarray(offset, this.position)) : '';
    const parameter = this.readParameter();
    if (this.bytes[this.position] === 32) this.position++;
    return { word, parameter, offset };
  }

  private readParameter(): number | undefined {
    const negative = this.bytes[this.position] === 45 && isDigit(this.bytes[this.position + 1]!);
    if (negative) this.position++;
    if (!isDigit(this.bytes[this.position]!)) return undefined;
    let parameter = 0;
    while (isDigit(this.bytes[this.position]!)) {
      parameter = Math.min(0x7fffffff, parameter * 10 + this.readByte() - 48);
    }
    return negative ? -parameter : parameter;
  }

  readHexEscape(): number {
    const high = hexDigit(this.readByte());
    const low = hexDigit(this.readByte());
    return high >= 0 && low >= 0 ? high * 16 + low : -1;
  }

  readBinary(length: number | undefined): Uint8Array {
    if (length === undefined || length < 0 || this.position + length > this.bytes.length) {
      throw new Error('Invalid RTF binary data');
    }
    const start = this.position;
    this.position += length;
    return this.bytes.subarray(start, this.position);
  }

  skipLineFeed(): void {
    if (this.bytes[this.position] === 10) this.position++;
  }
}
