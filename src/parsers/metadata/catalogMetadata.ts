export interface ExtractedCloudBookMetadata {
  format: string;
  title: string;
  authors: string[];
  series?: string;
  seriesIndex?: number;
  language?: string;
}

export interface HeaderInfo {
  kind: 'epub' | 'fb2.zip' | 'fb2' | 'fb3';
  fileName: string;
  size: number;
}

export function stripStem(fileName: string): string {
  return (
    fileName
      .replace(/\.(fb2\.zip|fb[23]|epub|txt|md|markdown|docx?|rtf|pdf|djvu?|zip|7z|rar)$/i, '')
      .trim() || fileName
  );
}

export function fallbackCatalogMetadata(fileName: string): ExtractedCloudBookMetadata {
  const name = fileName.trim().toLowerCase();
  const suffix = name.endsWith('.fb2.zip') ? 'fb2.zip' : name.split('.').pop();
  return {
    format: suffix === 'markdown' ? 'md' : suffix || 'book',
    title: stripStem(fileName),
    authors: [],
  };
}
