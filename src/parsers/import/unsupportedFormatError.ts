export class UnsupportedFormatError extends Error {
  constructor(readonly format: string) {
    super(`Unsupported book format: ${format}`);
    this.name = 'UnsupportedFormatError';
  }
}
