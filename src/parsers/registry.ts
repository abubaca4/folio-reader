import type { BookFormat } from '@/types/book';
import type { BookFormatParser } from './core/contracts';
export type * from './core/contracts';
export { PARSER_VERSION } from './core/version';

import { bookExtensions, inferBookFormatFromFileName } from './core/formats';
import { loaders } from './registry/loaders';
export { inferBookFormatFromFileName };

class ParserRegistry {
  private readonly parsers = new Map<BookFormat, BookFormatParser>();

  register(parser: BookFormatParser): void {
    this.parsers.set(parser.format, parser);
  }

  getByFormat(format: BookFormat): BookFormatParser | undefined {
    return this.parsers.get(format);
  }

  private readonly loading = new Map<BookFormat, Promise<BookFormatParser>>();

  async getOrLoadByFormat(format: BookFormat): Promise<BookFormatParser | undefined> {
    const existing = this.parsers.get(format);
    if (existing) return existing;
    let pending = this.loading.get(format);
    if (!pending) {
      pending = loaders[format]()
        .then((parser) => {
          const override = this.parsers.get(format);
          if (override) return override;
          this.register(parser);
          return parser;
        })
        .finally(() => this.loading.delete(format));
      this.loading.set(format, pending);
    }
    return pending;
  }

  findForFileName(fileName: string): BookFormatParser | undefined {
    for (const parser of this.parsers.values()) {
      if (parser.canParse(fileName)) {
        return parser;
      }
    }
    return undefined;
  }

  async findOrLoadForFileName(fileName: string): Promise<BookFormatParser | undefined> {
    const existing = this.findForFileName(fileName);
    if (existing) return existing;
    const inferred = inferBookFormatFromFileName(fileName);
    if (!inferred) return undefined;
    return this.getOrLoadByFormat(inferred);
  }

  listSupportedExtensions(): string[] {
    const extensions = new Set<string>(bookExtensions);
    for (const parser of this.parsers.values()) {
      for (const suffix of parser.extensions) extensions.add(suffix);
    }
    return [...extensions];
  }
}

export const parserRegistry = new ParserRegistry();
