import { installParserPrompts } from '@/parsers/core/prompts';

installParserPrompts({
  async text(sample, signal) {
    const { promptTextEncoding } = await import('./TextEncodingDialog');
    return promptTextEncoding(sample, signal);
  },
  async pdf(request, signal) {
    const { promptPdfPassword } = await import('./PdfPasswordDialog');
    return promptPdfPassword(request, signal);
  },
});
