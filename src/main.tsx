import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { registerSW } from 'virtual:pwa-register';
import { syncDocumentLanguage } from './i18n';
import { App } from './App';
import './styles/tokens.css';
import './styles/app.css';

syncDocumentLanguage();

function Root() {
  const [offlineReady, setOfflineReady] = useState(false);
  const [needRefresh, setNeedRefresh] = useState(false);
  const [updateSW, setUpdateSW] = useState<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    // Dev origins must never be SW-controlled: a stale SW left over from an
    // earlier production/preview serve on this origin would keep serving
    // the old bundle. Unregister leftovers in development.
    if (import.meta.env.DEV) {
      void navigator.serviceWorker?.getRegistrations().then((regs) => {
        for (const reg of regs) void reg.unregister();
      }).catch(() => {});
      return;
    }
    const hadController = Boolean(navigator.serviceWorker?.controller);
    let refreshing = false;
    const onControllerChange = () => {
      // A new SW took control after this page loaded: reload once into it.
      // First installs (no controller at load) skip this — nothing changed
      // underneath the already-correct fresh page.
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    };
    navigator.serviceWorker?.addEventListener('controllerchange', onControllerChange);
    let registrationRefCleanup: () => void = () => {};
    const update = registerSW({
      immediate: true,
      onOfflineReady() {
        setOfflineReady(true);
      },
      onNeedRefresh() {
        setNeedRefresh(true);
      },
      onRegisteredSW(_swUrl, registration) {
        if (!registration) return;
        const checkForUpdate = () => {
          void registration.update().catch(() => {});
        };
        const interval = window.setInterval(checkForUpdate, 30 * 60 * 1000);
        const onVisibility = () => {
          if (document.visibilityState === 'visible') checkForUpdate();
        };
        document.addEventListener('visibilitychange', onVisibility);
        registrationRefCleanup = () => {
          window.clearInterval(interval);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      },
    });
    setUpdateSW(() => update);
    return () => {
      navigator.serviceWorker?.removeEventListener('controllerchange', onControllerChange);
      registrationRefCleanup();
    };
  }, []);

  return (
    <App
      offlineReady={offlineReady}
      needRefresh={needRefresh}
      onReloadPwa={() => {
        void updateSW?.(true);
      }}
    />
  );
}

// MSAL may return to the registered SPA URL in a hidden iframe during silent renewal.
// Leave the OAuth response intact for the parent window to consume.
const silentOAuthFrame = window.self !== window.top &&
  [window.location.hash.slice(1), window.location.search].some((value) => {
    const params = new URLSearchParams(value);
    return params.has('state') && (params.has('code') || params.has('error'));
  });
const container = document.getElementById('app');
if (container && !silentOAuthFrame) {
  render(<Root />, container);
}
