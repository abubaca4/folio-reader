import { LibraryIcon, MenuIcon, ReadingModeIcon, ThemeModeIcon } from '@/components/icons';
import { SettingsNavButton } from '@/components/SettingsNavButton';
import { t, type LanguagePreference, type setLanguagePreference } from '@/i18n';
import { type AppRoute, navigateTo } from '@/router/hashRouter';
import type { ThemeMode } from '@/types/reader';
import { TopbarLanguagePicker, type useLanguageMenu } from './TopbarLanguagePicker';
import type { useTopbarSwipe } from './topbarSwipe';

export function AppBottomBar({
  routeName,
  exitCloud,
  hasCachedBook,
  onOpenLibraryMenu,
  onCycleTheme,
  themeMode,
  languageMenu,
  preference,
  setPreference,
  swipe,
}: {
  routeName: AppRoute['name'];
  exitCloud: (() => void) | null;
  hasCachedBook: boolean;
  onOpenLibraryMenu: () => void;
  onCycleTheme: () => void;
  themeMode: ThemeMode;
  languageMenu: ReturnType<typeof useLanguageMenu>;
  preference: LanguagePreference;
  setPreference: typeof setLanguagePreference;
  swipe: ReturnType<typeof useTopbarSwipe>;
}) {
  return (
    <nav
      class="app-bottom-bar reader-bottom-bar"
      data-testid="app-bottom-bar"
      aria-label={t('app.name')}
      {...swipe}
    >
      <AppNavigation {...{ routeName, exitCloud, hasCachedBook, onOpenLibraryMenu }} />
      <div class="reader-bottom-bar-right">
        <ThemeButton {...{ themeMode, onCycleTheme }} />
        <TopbarLanguagePicker {...{ languageMenu, preference, setPreference }} />
      </div>
    </nav>
  );
}

function AppNavigation({
  routeName,
  exitCloud,
  hasCachedBook,
  onOpenLibraryMenu,
}: {
  routeName: AppRoute['name'];
  exitCloud: (() => void) | null;
  hasCachedBook: boolean;
  onOpenLibraryMenu: () => void;
}) {
  return (
    <div class="reader-bottom-bar-left">
      {routeName === 'library' && !exitCloud ? (
        <button
          type="button"
          class="nav-btn bar-icon-btn"
          data-testid="library-menu-btn"
          aria-label={t('reader.menu')}
          title={t('reader.menu')}
          onClick={(e) => {
            (e.currentTarget as HTMLButtonElement).blur();
            onOpenLibraryMenu();
          }}
        >
          <MenuIcon className="bar-icon" />
          <span class="bottom-bar-label">{t('reader.menu')}</span>
        </button>
      ) : (
        <button
          type="button"
          class="nav-btn bar-icon-btn"
          data-testid="bottom-nav-library"
          aria-label={t('nav.library')}
          title={t('nav.library')}
          onClick={(e) => {
            (e.currentTarget as HTMLButtonElement).blur();
            if (routeName === 'library' && exitCloud) exitCloud();
            else navigateTo({ name: 'library' });
          }}
        >
          <LibraryIcon className="bar-icon" />
          <span class="bottom-bar-label">{t('nav.library')}</span>
        </button>
      )}
      <button
        type="button"
        class="nav-btn bar-icon-btn"
        data-testid="bottom-nav-reader"
        disabled={!hasCachedBook}
        aria-label={t('nav.reader')}
        title={t('nav.reader')}
        onClick={(e) => {
          (e.currentTarget as HTMLButtonElement).blur();
          navigateTo({ name: 'reader' });
        }}
      >
        <ReadingModeIcon className="bar-icon" />
        <span class="bottom-bar-label">{t('nav.reader')}</span>
      </button>
      <SettingsNavButton
        label={t('nav.settings')}
        testId="bottom-nav-settings"
        current={routeName === 'settings'}
      />
    </div>
  );
}

function ThemeButton({
  themeMode,
  onCycleTheme,
}: {
  themeMode: ThemeMode;
  onCycleTheme: () => void;
}) {
  return (
    <button
      type="button"
      id="theme-select"
      data-testid="topbar-theme-btn"
      class="nav-btn bar-icon-btn"
      aria-label={`${t('theme.label')}: ${t(`theme.${themeMode}`)}`}
      title={`${t('theme.label')}: ${t(`theme.${themeMode}`)}`}
      onClick={(e) => {
        e.currentTarget.blur();
        onCycleTheme();
      }}
    >
      <ThemeModeIcon mode={themeMode} className="bar-icon" />
      <span class="bottom-bar-label">{t(`theme.${themeMode}`)}</span>
    </button>
  );
}
