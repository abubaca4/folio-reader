export interface DropboxMetadataItem {
  '.tag': 'file' | 'folder' | 'deleted' | string;
  id?: string;
  name: string;
  path_lower?: string;
  path_display?: string;
  size?: number;
  rev?: string;
  content_hash?: string;
  server_modified?: string;
  client_modified?: string;
}
