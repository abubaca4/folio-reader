import type { FileEntry } from '@zip.js/zip.js';
import {
  createDocxXmlParser,
  isWordName,
  readDocxXml,
  wordAttribute,
} from './packages/docxPackage';

interface ListLevel {
  format: string;
  start: number;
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

  wrap(id: string, depth: number, content: string): string | undefined {
    const instance = this.instances.get(id);
    if (!instance) return undefined;
    const definition = this.definitions.get(instance.definition)?.get(depth);
    const override = instance.overrides.get(depth);
    const format = override?.format ?? definition?.format ?? 'decimal';
    if (format === 'none') return undefined;
    const style = ` style="padding-inline-start:${Math.min(depth + 1, 5)}em;margin-block:0"`;
    if (format === 'bullet') return `<ul${style}><li>${content}</li></ul>`;
    let counts = this.counters.get(id);
    if (!counts) {
      counts = [];
      this.counters.set(id, counts);
    }
    const start = override?.start ?? definition?.start ?? 1;
    const number = (counts[depth] ?? start - 1) + 1;
    counts[depth] = number;
    counts.length = depth + 1;
    const type = HTML_NUMBER_TYPES.get(format) ?? '1';
    return `<ol type="${type}" start="${number}"${style}><li>${content}</li></ol>`;
  }
}

export async function readDocxNumbering(entry: FileEntry | undefined): Promise<DocxNumbering> {
  const definitions = new Map<string, Map<number, Partial<ListLevel>>>();
  const instances = new Map<string, ListInstance>();
  if (entry) {
    const parser = createDocxXmlParser();
    let levels: Map<number, Partial<ListLevel>> | undefined;
    let instance: ListInstance | undefined;
    let level: Partial<ListLevel> | undefined;
    parser.on('opentag', (tag) => {
      if (!isWordName(tag.uri)) return;
      const value = wordAttribute(tag, 'val');
      switch (tag.local) {
        case 'abstractNum': {
          const id = wordAttribute(tag, 'abstractNumId');
          if (id) {
            levels = new Map();
            definitions.set(id, levels);
          }
          break;
        }
        case 'num': {
          const id = wordAttribute(tag, 'numId');
          if (id) {
            instance = { definition: '', overrides: new Map() };
            instances.set(id, instance);
          }
          break;
        }
        case 'abstractNumId':
          if (instance && value) instance.definition = value;
          break;
        case 'lvl':
        case 'lvlOverride': {
          const depth = integer(wordAttribute(tag, 'ilvl'));
          const items = instance?.overrides ?? levels;
          if (!items || depth === undefined || depth < 0 || depth > 8) break;
          level = items.get(depth) ?? {};
          items.set(depth, level);
          break;
        }
        case 'numFmt':
          if (level) level.format = value;
          break;
        case 'startOverride':
        case 'start': {
          const start = integer(value);
          if (level && start !== undefined) level.start = start;
          break;
        }
      }
    });
    parser.on('closetag', (tag) => {
      if (!isWordName(tag.uri)) return;
      if (tag.local === 'abstractNum') levels = undefined;
      else if (tag.local === 'num') instance = undefined;
      else if (tag.local === 'lvl' || tag.local === 'lvlOverride') level = undefined;
    });
    await readDocxXml(entry, parser);
  }
  return new DocxNumbering(definitions, instances);
}
