import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { type XmlAttributes, xmlAttribute } from '../xml/attributes';
import { createXmlParser } from '../xml/events';
import { type ExtractedCloudBookMetadata, stripStem } from './catalogMetadata';

export function epubRootfilePath(xml: string, tolerant = false): string | undefined {
  let path: string | undefined;
  createXmlParser(
    {
      open(name, attrs) {
        if (name === 'rootfile' && !path) path = xmlAttribute(attrs, 'full-path');
      },
    },
    tolerant
  )
    .write(xml)
    .close();
  return path;
}

export function opfMetaAttributes(attrs: XmlAttributes) {
  return {
    name: xmlAttribute(attrs, 'name'),
    content: xmlAttribute(attrs, 'content'),
    property: xmlAttribute(attrs, 'property')?.trim(),
  };
}

type Field = 'title' | 'creator' | 'language' | 'series' | 'seriesIndex';

export function parseEpubOpfMetadata(xml: string, fileName: string): ExtractedCloudBookMetadata {
  const meta: ExtractedCloudBookMetadata = { format: 'epub', title: '', authors: [] };
  let capture: { field: Field; depth: number; text: string } | undefined;
  let depth = 0;

  function set(field: Field, raw: string) {
    const value = raw.trim();
    if (!value) return;
    switch (field) {
      case 'creator':
        meta.authors.push(value);
        break;
      case 'title':
      case 'series':
        meta[field] ||= value;
        break;
      case 'language':
        meta.language ??= normalizeBookLanguage(value);
        break;
      case 'seriesIndex': {
        const index = Number(value);
        if (Number.isFinite(index)) meta.seriesIndex ??= index;
      }
    }
  }

  createXmlParser(
    {
      open(name, attrs) {
        depth++;
        if (capture) return;
        if (name === 'title' || name === 'creator' || name === 'language') {
          capture = { field: name, depth, text: '' };
        } else if (name === 'meta') {
          const { name: key, content, property } = opfMetaAttributes(attrs);
          if (property === 'belongs-to-collection') capture = { field: 'series', depth, text: '' };
          else if (property === 'group-position')
            capture = { field: 'seriesIndex', depth, text: '' };
          else if (content && key === 'calibre:series') set('series', content);
          else if (content && key === 'calibre:series_index') set('seriesIndex', content);
        }
      },
      text(value) {
        if (capture) capture.text += value;
      },
      close() {
        if (capture?.depth === depth) {
          set(capture.field, capture.text);
          capture = undefined;
        }
        depth--;
      },
    },
    true
  )
    .write(xml)
    .close();

  meta.title ||= stripStem(fileName);
  return meta;
}
