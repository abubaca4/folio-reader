import type { LocalFileStore, PlatformAdapter } from './types';
import { createWebPlatform } from './web';

let platformInstance: PlatformAdapter | null = null;

export function getPlatform(): PlatformAdapter {
  if (!platformInstance) {
    platformInstance = createWebPlatform();
  }
  return platformInstance;
}

export function setPlatformFileStore(fileStore: LocalFileStore): void {
  platformInstance = createWebPlatform(fileStore);
}

export * from './env';
export * from './types';
