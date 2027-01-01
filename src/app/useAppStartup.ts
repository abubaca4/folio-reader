import { useEffect, useRef } from 'preact/hooks';
import type { t as translate } from '@/i18n';
import {
  isStandaloneDisplayMode,
  readStandaloneBook,
  rememberStandaloneBook,
} from '@/pwa/standaloneReading';
import { type AppViewRoute, isBareAppHash, replaceStartupReaderUrl } from '@/router/hashRouter';
import {
  type ConnectionStore,
  getBookMetadata,
  getConnectionStore,
  loadSyncedSettings,
} from '@/storage';
import { type CloudSyncEngine, configureCloudSyncEngine } from '@/sync';

type OAuthOutcome = Awaited<ReturnType<ConnectionStore['completeOAuthRedirectCallback']>>;

function oneDriveNotice(error: string | undefined, t: typeof translate): string {
  switch (error) {
    case undefined:
    case '':
      return t('library.onedriveConnected');
    case 'account_mismatch':
      return t('library.onedriveAccountMismatch');
    case 'write_not_granted':
      return t('library.onedriveWriteNotGranted');
    default: {
      const code = /^AADSTS\d+$/.test(error) ? ` (${error})` : '';
      return t('library.onedriveLoginFailed', { code });
    }
  }
}

function syncAfterOAuth(
  oauthOutcome: OAuthOutcome,
  store: ConnectionStore,
  engine: CloudSyncEngine,
  setCloudConfigNotice: (notice: string) => void,
  t: typeof translate
) {
  if (oauthOutcome.providerType === 'onedrive') {
    setCloudConfigNotice(oneDriveNotice(oauthOutcome.error, t));
    if (store.getActiveSyncProvider()) void engine.syncIfStale(20_000);
    return;
  }
  if (oauthOutcome.providerType === 'dropbox' && oauthOutcome.error === 'account_mismatch') {
    setCloudConfigNotice(t('library.dropboxAccountMismatch'));
    return;
  }
  if (oauthOutcome.handled && !oauthOutcome.error) {
    if (oauthOutcome.appliedCloudConfigSubfolder) {
      setCloudConfigNotice(
        t('library.cloudConfigApplied', { folder: oauthOutcome.appliedCloudConfigSubfolder })
      );
    }
    void engine.syncNow({ forcePull: true, fullPush: true });
    return;
  }
  if (store.getActiveSyncProvider()) void engine.syncIfStale(20_000);
  else void engine.flushIfDirty();
}

async function restoreStartupReader(
  canRestore: () => boolean,
  setRoute: (route: AppViewRoute) => void,
  setIsReaderFullscreen: (fullscreen: boolean) => void
) {
  if (!canRestore()) return;
  const pathHash = readStandaloneBook();
  if (!pathHash) return;

  const book = await getBookMetadata(pathHash).catch(() => null);
  if (!canRestore() || readStandaloneBook() !== pathHash) return;
  if (book === null) return;
  if (!book || book.cachedWithoutReading || book.relativePath.startsWith('staged-book/')) {
    rememberStandaloneBook();
    return;
  }

  const route = { name: 'reader', pathHash, automaticResume: true } as const;
  setRoute(route);
  setIsReaderFullscreen(false);
  replaceStartupReaderUrl(route);
}

export function useAppStartup(
  t: typeof translate,
  setRoute: (route: AppViewRoute) => void,
  setIsReaderFullscreen: (fullscreen: boolean) => void,
  setCloudConfigNotice: (notice: string) => void
) {
  const launch = useRef(typeof window === 'undefined' ? null : window.location.href);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;
    const canRestore = () => active && launch.current === window.location.href;
    const cancelRestore = () => {
      launch.current = null;
    };
    if (isStandaloneDisplayMode() && isBareAppHash(window.location.hash)) {
      window.addEventListener('hashchange', cancelRestore);
      window.addEventListener('popstate', cancelRestore);
    } else {
      cancelRestore();
    }
    const stopWatchingRoute = () => {
      window.removeEventListener('hashchange', cancelRestore);
      window.removeEventListener('popstate', cancelRestore);
    };

    const store = getConnectionStore();
    const engine = configureCloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      getActiveSyncSourceId: () => store.getActiveSyncSourceId(),
      getBookSourceProviders: () => store.getBookSourceProviders(),
      onSyncedSettingsApplied: (synced) =>
        store.applyMetadataCatalogFlags(synced.metadataCatalogSources),
    });
    const stopLifecycle = engine.startLifecycleListeners();

    void (async () => {
      await store.waitForHydration();
      if (!active) return;

      // Handle OAuth 2.0 PKCE redirects before restoring the initial route.
      const oauthOutcome = await store.completeOAuthRedirectCallback();
      if (!active) return;

      // Re-apply metadata-catalog enable flags already present in synced
      // settings (e.g. a connection created after the last settings pull).
      store.applyMetadataCatalogFlags(loadSyncedSettings().metadataCatalogSources);
      if (!active) return;

      syncAfterOAuth(oauthOutcome, store, engine, setCloudConfigNotice, t);
      if (oauthOutcome.handled) {
        // replaceState cleans the callback URL without firing hashchange.
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        return;
      }
      await restoreStartupReader(canRestore, setRoute, setIsReaderFullscreen);
    })().finally(stopWatchingRoute);

    return () => {
      active = false;
      stopWatchingRoute();
      stopLifecycle();
    };
  }, [t, setRoute, setIsReaderFullscreen, setCloudConfigNotice]);
}
