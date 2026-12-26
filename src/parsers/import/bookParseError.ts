import { UnsupportedFormatError } from './unsupportedFormatError';

export class BookParseError extends Error {
  constructor(
    readonly fileName: string,
    override readonly cause: unknown
  ) {
    super(`Could not read ${fileName}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'BookParseError';
  }
}

export function getUnsupportedFormat(error: unknown): string | undefined {
  if (error instanceof UnsupportedFormatError) return error.format;
  return error instanceof BookParseError ? getUnsupportedFormat(error.cause) : undefined;
}
