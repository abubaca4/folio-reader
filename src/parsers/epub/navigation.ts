import type { TocItem } from '@/types/book';
import { readEntryText, type EpubEntryLookup } from '../packages/epubEntries';
import { decodeArchivePath, resolvePosixPath } from '../packages/paths';
import { xmlLocalName, type XmlAttributes } from '../xml/attributes';
import type { EpubPackage } from './package';
import { SimpleXmlWalker } from './xml';

class NavigationTree {
  readonly root: TocItem[] = [];
  private readonly stack: TocItem[] = [];

  constructor(
    private readonly basePath: string,
    private readonly spineHrefs: string[]
  ) {}

  get current() {
    return this.stack.at(-1);
  }

  open(id: string) {
    const item: TocItem = { id, title: '', chapterIndex: 0, children: [] };
    (this.current?.children ?? this.root).push(item);
    this.stack.push(item);
  }

  label(text: string) {
    const item = this.current;
    if (item && !item.title) item.title = text.replace(/\s+/g, ' ').trim();
  }

  link(href: string) {
    const item = this.current;
    if (!item) return;
    const [rawPath, fragment] = href.split('#');
    const path = decodeArchivePath(rawPath ?? '');
    const resolved = path ? resolvePosixPath(this.basePath, path) : this.basePath;
    let index = this.spineHrefs.indexOf(resolved);
    if (index < 0) {
      const lower = resolved.toLowerCase();
      index = this.spineHrefs.findIndex((entry) => entry.toLowerCase() === lower);
    }
    item.chapterIndex = Math.max(0, index);
    item.anchorId = fragment || undefined;
  }

  close() {
    const item = this.stack.pop();
    if (item && !item.title) item.title = `Chapter ${item.chapterIndex + 1}`;
  }
}

class Nav {
  private depth = 0;
  private anchor?: { href: string; label: string };
  private id = 0;

  constructor(private readonly tree: NavigationTree) {}

  open(name: string, attrs: XmlAttributes) {
    if (name === 'nav') {
      const type = attrs['epub:type'] ?? attrs.type ?? '';
      if (type.split(/\s+/).includes('toc') || attrs.role === 'doc-toc') this.depth = 1;
      else if (this.depth) this.depth++;
      return;
    }
    if (!this.depth) return;
    if (name === 'li') this.tree.open(`epub-toc-${this.id++}`);
    else if (name === 'a' && this.tree.current) this.anchor = { href: attrs.href ?? '', label: '' };
  }

  text(value: string) {
    if (this.depth && this.anchor) this.anchor.label += value;
  }

  close(name: string) {
    if (!this.depth) return;
    if (name === 'nav') {
      this.depth--;
    } else if (name === 'li') {
      this.tree.close();
    } else if (name === 'a' && this.anchor) {
      if (this.tree.current && !this.tree.current.title) {
        this.tree.label(this.anchor.label);
        this.tree.link(this.anchor.href);
      }
      this.anchor = undefined;
    }
  }
}

class Ncx {
  private inLabel = false;
  private inText = false;
  private label = '';
  private id = 0;

  constructor(private readonly tree: NavigationTree) {}

  open(name: string, attrs: XmlAttributes) {
    switch (name) {
      case 'navpoint':
        this.tree.open(attrs.id || `ncx-${this.id++}`);
        break;
      case 'navlabel':
        this.inLabel = true;
        this.label = '';
        break;
      case 'text':
        if (this.inLabel) this.inText = true;
        break;
      case 'content':
        this.tree.link(attrs.src ?? '');
        break;
    }
  }

  text(value: string) {
    if (this.inLabel && this.inText) this.label += value;
  }

  close(name: string) {
    switch (name) {
      case 'text':
        this.inText = false;
        break;
      case 'navlabel':
        this.inLabel = false;
        this.tree.label(this.label);
        break;
      case 'navpoint':
        this.tree.close();
        break;
    }
  }
}

function navigationPaths(book: EpubPackage) {
  let nav: string | undefined;
  let ncx: string | undefined;
  for (const item of book.manifest.values()) {
    if (!nav && item.properties.includes('nav')) nav = item.path;
    if (!ncx && (item.id === book.spineTocId || item.mediaType === 'application/x-dtbncx+xml')) {
      ncx = item.path;
    }
  }
  return { nav, ncx };
}

export async function readNavigation(
  book: EpubPackage,
  findEntry: EpubEntryLookup,
  spineHrefs: string[],
  signal?: AbortSignal
) {
  const { nav, ncx } = navigationPaths(book);
  for (const [path, Parser] of [
    [nav, Nav],
    [ncx, Ncx],
  ] as const) {
    const entry = path ? findEntry(path) : undefined;
    if (!entry || !path) continue;
    const xml = await readEntryText(entry);
    signal?.throwIfAborted();
    const tree = new NavigationTree(path, spineHrefs);
    const parser = new Parser(tree);
    new SimpleXmlWalker(
      (name, attrs) => parser.open(xmlLocalName(name), attrs),
      (text) => parser.text(text),
      (name) => parser.close(xmlLocalName(name))
    ).parse(xml);
    if (tree.root.length) return tree.root;
  }
  return spineHrefs.map((href, index) => ({
    id: `spine-toc-${index}`,
    title: href.split('/').pop() ?? `Section ${index + 1}`,
    chapterIndex: index,
    children: [],
  }));
}
