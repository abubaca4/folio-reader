import { xmlAttribute, type XmlAttributes } from './attributes';

const inline = 'image emphasis strong style strikethrough sub sup code a';
const prose = 'p poem cite subtitle table empty-line';
const sectionHeader = 'image title epigraph annotation';
const titleInfo =
  'genre author book-title annotation keywords date coverpage lang src-lang translator sequence custom-info';
const author = 'first-name middle-name last-name nickname home-page email id';

// Keep the placement rules permissive for the layouts accepted by the renderer.
// Unknown elements are transparent to recovery and never cause an implicit close.
const children = new Map(
  Object.entries({
    fictionbook: 'stylesheet description body binary',
    description: 'title-info src-title-info document-info publish-info custom-info output',
    'title-info': titleInfo,
    'src-title-info': titleInfo,
    'document-info': 'author program-used date src-url src-ocr id version history publisher',
    'publish-info': 'book-name publisher city year isbn sequence',
    author,
    translator: author,
    publisher: author,
    sequence: 'sequence',
    output: 'part output-document-class',
    coverpage: 'image',
    'book-title': `p ${inline}`,
    body: `section ${sectionHeader} ${prose}`,
    section: `section ${sectionHeader} ${prose}`,
    annotation: `${prose} image`,
    history: `${prose} image`,
    title: 'p empty-line image',
    cite: 'p poem empty-line subtitle table text-author',
    epigraph: 'p poem cite v empty-line text-author',
    poem: 'title epigraph subtitle stanza v text-author date',
    stanza: 'title epigraph subtitle v image',
    table: 'tr',
    tr: 'td th',
    td: `p ${inline}`,
    th: `p ${inline}`,
    p: inline,
    v: inline,
    subtitle: `p ${inline}`,
    'text-author': inline,
    ...Object.fromEntries(inline.split(' ').map((tag) => [tag, inline])),
  }).map(([parent, tags]) => [parent, new Set(tags.split(' '))])
);

const knownTags = new Set(['fictionbook', ...[...children.values()].flatMap((tags) => [...tags])]);
const inlineTags = new Set(inline.split(' '));
const rootChildren = children.get('fictionbook')!;
const metadataSections = new Set(['title-info', 'src-title-info', 'document-info', 'publish-info']);

export const structuralBoundaries = new Set([
  'fictionbook',
  'description',
  'title-info',
  'src-title-info',
  'document-info',
  'publish-info',
  'body',
  'section',
  'annotation',
  'history',
]);

interface OpenTag {
  name: string;
  id?: string;
  notesBody?: boolean;
  subtitleText?: { visible: boolean };
}

export function fb2OpenTag(name: string, attrs: XmlAttributes): OpenTag {
  if (name === 'section') return { name, id: xmlAttribute(attrs, 'id') };
  if (name === 'subtitle') return { name, subtitleText: { visible: false } };
  if (name !== 'body') return { name };
  const bodyName = xmlAttribute(attrs, 'name')?.toLowerCase();
  return { name, notesBody: bodyName === 'notes' || bodyName === 'comments' };
}

export function inheritSubtitleText(tag: OpenTag, parent?: OpenTag) {
  if (parent?.subtitleText && (inlineTags.has(tag.name) || !knownTags.has(tag.name))) {
    tag.subtitleText = parent.subtitleText;
  }
}

function isNewNote(stack: readonly OpenTag[], index: number, tag: OpenTag) {
  const section = stack[index]!;
  return (
    tag.name === 'section' &&
    tag.id &&
    section.name === 'section' &&
    section.id &&
    section.id !== tag.id &&
    stack[index - 1]?.notesBody
  );
}

function isScopeBoundary(parent: string, child: string) {
  if (rootChildren.has(child)) return false;
  if (metadataSections.has(parent) && metadataSections.has(child)) return false;
  return structuralBoundaries.has(parent) && !['annotation', 'history'].includes(parent);
}

function linkRecoveryIndex(stack: readonly OpenTag[]) {
  for (let i = stack.length - 1; i >= 0; i--) {
    const name = stack[i]!.name;
    if (name === 'a') return i;
    if (knownTags.has(name) && !inlineTags.has(name)) break;
  }
  return stack.length;
}

function allows(parent: OpenTag, child: string) {
  if (parent.name === 'subtitle' && child === 'p' && parent.subtitleText?.visible) return false;
  return children.get(parent.name)?.has(child);
}

export function fb2RecoveryIndex(stack: readonly OpenTag[], tag: OpenTag): number {
  if (tag.name === 'a') return linkRecoveryIndex(stack);
  let closeFrom = stack.length;
  if (!knownTags.has(tag.name) || (inlineTags.has(tag.name) && tag.name !== 'image')) {
    return closeFrom;
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    const parent = stack[i]!;
    if (allows(parent, tag.name)) {
      // A new ID and open prose indicate a missing note close. With closed
      // prose the section can still contain an intentional nested detail.
      if (closeFrom < stack.length && isNewNote(stack, i, tag)) return i;
      return closeFrom;
    }
    if (isScopeBoundary(parent.name, tag.name)) break;
    if (knownTags.has(parent.name) && !inlineTags.has(parent.name)) closeFrom = i;
  }
  return closeFrom;
}
