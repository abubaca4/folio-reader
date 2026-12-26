import { API, flattenDiagnosticMessage } from 'typescript/sync';
import { NodeFlags } from 'typescript/ast';

export function withCompiler(read) {
  const api = new API();
  try {
    return read(api);
  } finally {
    api.close();
  }
}

export function withSource(api, file, text, read) {
  // The native parser strips a UTF-8 BOM. Preserve its UTF-16 position for Oxlint spans.
  const input = text.replace(/^\uFEFF/, ' ');
  const lease = api.createSourceFile(file, input);
  try {
    const source = lease.sourceFile;
    if (source.flags & NodeFlags.ThisNodeOrAnySubNodesHasError) {
      const { diagnostics } = api.transpileModule(input, {
        fileName: file,
        reportDiagnostics: true,
      });
      const message = diagnostics?.[0]
        ? flattenDiagnosticMessage(diagnostics[0], '\n')
        : 'Syntax error';
      throw Error(file + ': ' + message);
    }
    return read(source);
  } finally {
    lease.dispose();
  }
}
