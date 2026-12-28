export function dropboxDownloadArg(url: string, headers: Headers): { path: string } | null {
  if (url !== 'https://content.dropboxapi.com/2/files/download') return null;
  return JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as { path: string };
}
