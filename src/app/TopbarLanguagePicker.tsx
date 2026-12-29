import { useEffect, useRef, useState } from 'preact/hooks';
import { GlobeIcon } from '@/components/icons';
import {
  getNextCycledLanguage,
  getRegisteredLocales,
  t,
  type LanguagePreference,
  type LocaleMeta,
  type setLanguagePreference,
} from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';

export function useLanguageMenu(availableLocales: readonly LocaleMeta[] | undefined) {
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const langPickerRef = useRef<HTMLDivElement>(null);
  const locales = availableLocales ?? getRegisteredLocales();
  const showLanguageMenu = locales.length > 2;
  useOverlayBackHandler(showLanguageMenu && langMenuOpen, () => setLangMenuOpen(false));
  return { langMenuOpen, setLangMenuOpen, langPickerRef, locales, showLanguageMenu };
}

export function useLanguageMenuDismissal({
  langMenuOpen,
  langPickerRef,
  setLangMenuOpen,
}: ReturnType<typeof useLanguageMenu>) {
  useEffect(() => {
    if (!langMenuOpen) return;
    const onDocPointerDown = (e: MouseEvent) => {
      if (langPickerRef.current && !langPickerRef.current.contains(e.target as Node)) {
        setLangMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLangMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [langMenuOpen, langPickerRef, setLangMenuOpen]);
}

export function TopbarLanguagePicker({
  languageMenu: { langMenuOpen, setLangMenuOpen, langPickerRef, locales, showLanguageMenu },
  preference,
  setPreference,
}: {
  languageMenu: ReturnType<typeof useLanguageMenu>;
  preference: LanguagePreference;
  setPreference: typeof setLanguagePreference;
}) {
  const activeLocaleMeta = locales.find((l) => l.code === preference);
  const activeLangShortLabel =
    preference === 'auto'
      ? t('language.auto')
      : (activeLocaleMeta?.shortCode ?? String(preference).toUpperCase());
  const activeLangFullName =
    preference === 'auto'
      ? t('language.auto')
      : (activeLocaleMeta?.nativeName ?? String(preference).toUpperCase());
  return (
    <div ref={langPickerRef} class="topbar-lang-picker">
      <button
        type="button"
        id="lang-select"
        data-testid="topbar-lang-btn"
        class="nav-btn bar-icon-btn"
        aria-label={`${t('language.label')}: ${activeLangFullName}`}
        title={`${t('language.label')}: ${activeLangFullName}`}
        aria-haspopup={showLanguageMenu ? 'menu' : undefined}
        aria-expanded={showLanguageMenu ? langMenuOpen : undefined}
        onClick={(e) => {
          (e.currentTarget as HTMLButtonElement).blur();
          if (showLanguageMenu) {
            setLangMenuOpen((v) => !v);
          } else {
            setPreference(getNextCycledLanguage(preference, locales));
          }
        }}
      >
        <GlobeIcon className="bar-icon" />
        <span class="bottom-bar-label">{activeLangShortLabel}</span>
      </button>

      {showLanguageMenu && langMenuOpen && (
        <div class="topbar-lang-menu card" role="menu" data-testid="topbar-lang-menu">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={preference === 'auto'}
            class={`topbar-lang-option ${preference === 'auto' ? 'topbar-lang-option-active' : ''}`}
            data-testid="topbar-lang-option-auto"
            onClick={() => {
              setPreference('auto');
              setLangMenuOpen(false);
            }}
          >
            {t('language.auto')}
          </button>
          {locales.map((loc) => (
            <button
              key={loc.code}
              type="button"
              role="menuitemradio"
              aria-checked={preference === loc.code}
              class={`topbar-lang-option ${preference === loc.code ? 'topbar-lang-option-active' : ''}`}
              data-testid={`topbar-lang-option-${loc.code}`}
              onClick={() => {
                setPreference(loc.code as LanguagePreference);
                setLangMenuOpen(false);
              }}
            >
              {loc.nativeName}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
