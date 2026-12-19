import type { WordDetails } from '../wordBlocks';
import type { RtfPicture } from './pictures';

type Destination = 'body' | 'ignore' | 'font' | 'styles' | 'info' | 'title' | 'author' | 'picture';

export interface Group {
  destination: Destination;
  codepage: number;
  font?: number;
  unicodeSkip: number;
  style: number;
  heading?: number;
  styleDefinition?: number;
  picture?: RtfPicture;
  metadata?: string[];
  ignorable: boolean;
  alternateGroups?: number;
}

const DEPTH_LIMIT = 2048;

const IGNORED = new Set([
  'annotation',
  'background',
  'colortbl',
  'creatim',
  'datastore',
  'doccomm',
  'filetbl',
  'fldinst',
  'footer',
  'footerf',
  'footerl',
  'footerr',
  'footnote',
  'generator',
  'header',
  'headerf',
  'headerl',
  'headerr',
  'listoverridetable',
  'listtable',
  'nonshppict',
  'objdata',
  'object',
  'operator',
  'pn',
  'pntxta',
  'pntxtb',
  'printim',
  'revtbl',
  'revtim',
  'rsidtbl',
  'shp',
  'themedata',
  'xmlnstbl',
]);

function ignore(group: Group): void {
  group.destination = 'ignore';
  group.metadata = undefined;
}

export class RtfGroups {
  private stack: Group[] = [];
  private styles = new Map<number, { heading?: number; flags: number }>();
  current: Group = {
    destination: 'body',
    codepage: 1252,
    unicodeSkip: 1,
    style: 0,
    ignorable: false,
  };

  constructor(private readonly details: WordDetails) {}

  get isOutsideRoot(): boolean {
    return this.stack.length === 0;
  }

  open(): void {
    if (this.stack.length >= DEPTH_LIMIT) throw new Error('RTF group nesting limit exceeded');
    const parent = this.current;
    const alternate = parent.alternateGroups;
    if (alternate) parent.alternateGroups = alternate - 1;
    this.stack.push(parent);
    this.current = { ...parent, ignorable: false, alternateGroups: undefined };
    if (alternate === 2) ignore(this.current);
  }

  close(): RtfPicture | undefined {
    const group = this.current;
    const parent = this.stack.pop();
    if (!parent) throw new Error('Invalid RTF group ending');
    if (
      group.destination === 'styles' &&
      group.styleDefinition !== parent.styleDefinition &&
      group.styleDefinition !== undefined
    ) {
      this.styles.set(group.styleDefinition, { heading: group.heading, flags: group.style });
    }
    if (group.metadata && group.metadata !== parent.metadata) this.saveMetadata(group);
    this.current = parent;
    return group.picture !== parent.picture ? group.picture : undefined;
  }

  private saveMetadata(group: Group): void {
    const value = group.metadata!.join('').trim();
    if (!value) return;
    if (group.destination === 'title') this.details.title = value;
    if (group.destination === 'author') this.details.authors = [value];
  }

  acceptsControl(word: string): boolean {
    const group = this.current;
    if (group.destination === 'ignore') return false;
    const unknownDestination = group.ignorable && word !== 'shppict' && word !== 'ud';
    group.ignorable = false;
    if (!unknownDestination && !IGNORED.has(word)) return true;
    ignore(group);
    return false;
  }

  visitDestination(word: string): boolean {
    const group = this.current;
    switch (word) {
      case 'fonttbl':
        group.destination = 'font';
        return true;
      case 'stylesheet':
        group.destination = 'styles';
        return true;
      case 'info':
        group.destination = 'info';
        return true;
      case 'title':
      case 'author':
        if (group.destination !== 'info') return false;
        group.destination = word;
        group.metadata = [];
        return true;
      default:
        return false;
    }
  }

  applyStyle(id: number): void {
    const group = this.current;
    if (group.destination === 'styles') {
      group.styleDefinition = id;
      return;
    }
    const style = this.styles.get(id);
    group.heading = style?.heading;
    group.style = style?.flags ?? 0;
  }
}
