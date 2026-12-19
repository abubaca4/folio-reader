export interface ExtractedCloudBookMetadata {
  format: string;
  title: string;
  authors: string[];
  series?: string;
  seriesIndex?: number;
  language?: string;
}

export interface HeaderInfo {
  kind: 'epub' | 'fb2.zip' | 'fb2';
  fileName: string;
  size: number;
}

export function stripStem(fileName: string): string {
  return (
    fileName.replace(/\.(fb2\.zip|fb2|epub|txt|docx?|rtf|pdf|djvu?|zip|7z|rar)$/i, '').trim() ||
    fileName
  );
}
