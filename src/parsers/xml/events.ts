import { SaxesParser } from 'saxes';
import { type XmlAttributes, xmlLocalName } from './attributes';

interface XmlEvents {
  open: (name: string, attrs: XmlAttributes) => void;
  text?: (text: string) => void;
  close?: (name: string) => void;
}

export function createXmlParser({ open, text, close }: XmlEvents, tolerant = false) {
  const parser = new SaxesParser({ xmlns: false, position: false });
  if (tolerant) {
    parser.on('error', () => {
      // A partial header can end with its root and other elements still open.
    });
  }
  parser.on('opentag', (tag) => open(xmlLocalName(tag.name), tag.attributes));
  if (close) parser.on('closetag', (tag) => close(xmlLocalName(tag.name)));
  if (text) {
    parser.on('text', text);
    parser.on('cdata', text);
  }
  return parser;
}
