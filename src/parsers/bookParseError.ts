export class BookParseError extends Error {
  constructor(
    readonly fileName: string,
    cause: unknown
  ) {
    super(`Could not read ${fileName}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'BookParseError';
  }
}
