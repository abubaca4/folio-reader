import { SaxesParser } from 'saxes';

export class SimpleXmlWalker {
  private readonly saxes: SaxesParser;

  constructor(
    onOpen: (name: string, attrs: Record<string, string>) => void,
    onText: (text: string) => void,
    onClose: (name: string) => void
  ) {
    this.saxes = new SaxesParser({ xmlns: false, position: false });
    this.saxes.on('error', () => {
      // Recover from minor XML quirks in real-world EPUB metadata/XHTML.
    });
    this.saxes.on('opentag', (tag) => {
      onOpen(tag.name, tag.attributes as Record<string, string>);
    });
    this.saxes.on('text', onText);
    this.saxes.on('closetag', (tag) => {
      onClose(tag.name);
    });
  }

  parse(xml: string): void {
    this.saxes.write(xml);
    this.saxes.close();
  }
}
