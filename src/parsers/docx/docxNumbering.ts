import type { FileEntry } from '@zip.js/zip.js';
import type { SaxesTagNS } from 'saxes';
import { createDocxXmlParser, isWordName, readDocxXml, wordAttribute } from './docxXml';
import { readSheetParagraph, type SheetParagraphFormat } from './docxLayout';

interface ListLevel {
  format: string;
  start: number;
  sheet: SheetParagraphFormat;
}

interface ListInstance {
  definition: string;
  overrides: Map<number, Partial<ListLevel>>;
}

const HTML_NUMBER_TYPES = new Map([
  ['lowerLetter', 'a'],
  ['upperLetter', 'A'],
  ['lowerRoman', 'i'],
  ['upperRoman', 'I'],
]);

function integer(value: string | undefined): number | undefined {
  if (!value || !/^-?\d{1,9}$/.test(value)) return undefined;
  return Number(value);
}

export class DocxNumbering {
  private readonly counters = new Map<string, number[]>();

  constructor(
    private readonly definitions: Map<string, Map<number, Partial<ListLevel>>>,
    private readonly instances: Map<string, ListInstance>
  ) {}

  sheetIndent(id: string, depth: number): SheetParagraphFormat {
    const instance = this.instances.get(id);
    if (!instance) return {};
    return {
      ...this.definitions.get(instance.definition)?.get(depth)?.sheet,
      ...instance.overrides.get(depth)?.sheet,
    };
  }

  wrap(id: string, depth: number, content: string, itemAttributes: string): string | undefined {
    const instance = this.instances.get(id);
    if (!instance) return undefined;
    const definition = this.definitions.get(instance.definition)?.get(depth);
    const override = instance.overrides.get(depth);
    const format = override?.format ?? definition?.format ?? 'decimal';
    if (format === 'none') return undefined;
    const padding = `${Math.min(depth + 1, 5)}em`;
    const style = ` style="padding-inline-start:var(--docx-sheet-list-padding,${padding});margin-block:0"`;
    const item = `<li${itemAttributes}>${content}</li>`;
    if (format === 'bullet') return `<ul${style}>${item}</ul>`;
    const start = override?.start ?? definition?.start ?? 1;
    const number = this.increment(id, depth, start);
    const type = HTML_NUMBER_TYPES.get(format) ?? '1';
    return `<ol type="${type}" start="${number}"${style}>${item}</ol>`;
  }

  private increment(id: string, depth: number, start: number): number {
    let counts = this.counters.get(id);
    if (!counts) {
      counts = [];
      this.counters.set(id, counts);
    }
    const number = (counts[depth] ?? start - 1) + 1;
    counts[depth] = number;
    counts.length = depth + 1;
    return number;
  }
}

class NumberingDefinitions {
  readonly definitions = new Map<string, Map<number, Partial<ListLevel>>>();
  readonly instances = new Map<string, ListInstance>();
  private levels: Map<number, Partial<ListLevel>> | undefined;
  private instance: ListInstance | undefined;
  private level: Partial<ListLevel> | undefined;

  open(tag: SaxesTagNS): void {
    if (!isWordName(tag.uri)) return;
    switch (tag.local) {
      case 'abstractNum':
        this.openDefinition(wordAttribute(tag, 'abstractNumId'));
        break;
      case 'num':
        this.openInstance(wordAttribute(tag, 'numId'));
        break;
      case 'abstractNumId': {
        const value = wordAttribute(tag, 'val');
        if (this.instance && value) this.instance.definition = value;
        break;
      }
      case 'lvl':
      case 'lvlOverride':
        this.openLevel(integer(wordAttribute(tag, 'ilvl')));
        break;
      default:
        this.readLevelProperty(tag);
    }
  }

  close(tag: SaxesTagNS): void {
    if (!isWordName(tag.uri)) return;
    if (tag.local === 'abstractNum') this.levels = undefined;
    else if (tag.local === 'num') this.instance = undefined;
    else if (tag.local === 'lvl' || tag.local === 'lvlOverride') this.level = undefined;
  }

  private openDefinition(id: string | undefined): void {
    if (!id) return;
    this.levels = new Map();
    this.definitions.set(id, this.levels);
  }

  private openInstance(id: string | undefined): void {
    if (!id) return;
    this.instance = { definition: '', overrides: new Map() };
    this.instances.set(id, this.instance);
  }

  private openLevel(depth: number | undefined): void {
    const items = this.instance?.overrides ?? this.levels;
    if (!items || depth === undefined || depth < 0 || depth > 8) return;
    this.level = items.get(depth) ?? {};
    items.set(depth, this.level);
  }

  private readLevelProperty(tag: SaxesTagNS): void {
    if (!this.level) return;
    if (tag.local === 'numFmt') this.level.format = wordAttribute(tag, 'val');
    if (tag.local === 'start' || tag.local === 'startOverride') {
      const start = integer(wordAttribute(tag, 'val'));
      if (start !== undefined) this.level.start = start;
    }
    if (tag.local === 'ind') readSheetParagraph((this.level.sheet ??= {}), tag);
  }
}

export async function readDocxNumbering(
  entry: FileEntry | undefined,
  signal?: AbortSignal
): Promise<DocxNumbering> {
  const definitions = new NumberingDefinitions();
  if (entry) {
    const parser = createDocxXmlParser();
    parser.on('opentag', (tag) => definitions.open(tag));
    parser.on('closetag', (tag) => definitions.close(tag));
    await readDocxXml(entry, parser, { signal });
  }
  return new DocxNumbering(definitions.definitions, definitions.instances);
}
