import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';

const SECTIONS = [
  {
    id: 'text',
    title: 'settings.mobileText',
    groups: [
      ['body', 'settings.fontGroupBody'],
      ['heading', 'settings.fontGroupHeading'],
      ['status', 'settings.fontGroupStatus'],
      ['paragraphs', 'settings.mobileParagraphs'],
      ['typographyReset', 'settings.resetAllTypography'],
    ],
  },
  {
    id: 'page',
    title: 'settings.mobilePage',
    groups: [
      ['margins', 'settings.mobileMargins'],
      ['alignment', 'settings.mobileAlignment'],
      ['pageCount', 'settings.mobilePageCount'],
      ['desktopWidth', 'settings.desktopWidthMode'],
    ],
  },
  {
    id: 'appearance',
    title: 'settings.mobileAppearance',
    groups: [
      ['themeMode', 'theme.label'],
      ['light', 'settings.profileLight'],
      ['dark', 'settings.profileDark'],
      ['assets', 'settings.customAssetsSection'],
    ],
  },
  {
    id: 'reader',
    title: 'settings.mobileReading',
    groups: [
      ['reading', 'reader.modeLabel'],
      ['controls', 'settings.mobileControls'],
      ['tapZones', 'settings.tapZonesTitle'],
    ],
  },
  {
    id: 'device',
    title: 'settings.mobileDevice',
    groups: [
      ['cache', 'settings.cacheQuotaLimit'],
      ['service', 'settings.serviceDataTitle'],
    ],
  },
  {
    id: 'general',
    title: 'settings.mobileGeneral',
    groups: [
      ['language', 'language.label'],
      ['advanced', 'settings.mobileAdvanced'],
    ],
  },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];
export type MobileSettingsGroup = (typeof SECTIONS)[number]['groups'][number][0];

export function useMobileSettingsMenu(
  isMobile: boolean,
  summaries: Partial<Record<MobileSettingsGroup, string>>,
  version: string
) {
  const { t } = useI18n();
  const [section, setSection] = useState<SectionId | null>(null);
  const [group, setGroup] = useState<MobileSettingsGroup | null>(null);
  const sectionInfo = SECTIONS.find((entry) => entry.id === section);
  const groupInfo = sectionInfo?.groups.find(([id]) => id === group);
  const heading = useRef<HTMLHeadingElement>(null);
  const restore = useRef<{ id: string; scrollY: number } | null>(null);
  const sectionScroll = useRef(0);
  const groupScroll = useRef(0);

  const closeGroup = useCallback(() => {
    if (group) restore.current = { id: `settings-group-${group}`, scrollY: groupScroll.current };
    setGroup(null);
  }, [group]);
  const closeSection = useCallback(() => {
    if (section)
      restore.current = { id: `settings-section-${section}`, scrollY: sectionScroll.current };
    setGroup(null);
    setSection(null);
  }, [section]);

  useOverlayBackHandler(isMobile && Boolean(section), closeSection);
  useOverlayBackHandler(isMobile && Boolean(group), closeGroup);

  useLayoutEffect(() => {
    if (!isMobile || (!section && !restore.current)) return;
    const destination = restore.current;
    restore.current = null;
    const focus = destination ? document.getElementById(destination.id) : heading.current;
    focus?.focus({ preventScroll: true });
    window.scrollTo(0, destination?.scrollY ?? 0);
  }, [isMobile, section, group]);

  useEffect(() => {
    if (!isMobile || !section) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (group) closeGroup();
      else closeSection();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [isMobile, section, group, closeSection, closeGroup]);

  const menu = !isMobile ? null : (
    <section class="card settings-mobile-menu" data-testid="settings-mobile-menu">
      <div class="library-header-row">
        {section && (
          <button
            type="button"
            class="nav-btn settings-mobile-back"
            aria-label={t('settings.mobileBack')}
            data-testid="settings-mobile-back"
            onClick={group ? closeGroup : closeSection}
          >
            ←
          </button>
        )}
        <h1 ref={heading} tabIndex={-1}>
          {t(groupInfo?.[1] ?? sectionInfo?.title ?? 'nav.settings')}
        </h1>
        {!section && (
          <span
            class="badge"
            data-testid="settings-app-version"
          >{`${t('app.name')} v${version}`}</span>
        )}
      </div>
      {!sectionInfo &&
        SECTIONS.map(({ id, title, groups }) => (
          <button
            key={id}
            id={`settings-section-${id}`}
            type="button"
            class="nav-btn settings-menu-row"
            onClick={() => {
              sectionScroll.current = window.scrollY;
              setSection(id);
            }}
          >
            <span>
              {t(title)}
              <small>{summaries[groups[0][0]]}</small>
            </span>
            <span aria-hidden="true">›</span>
          </button>
        ))}
      {!group &&
        sectionInfo?.groups.map(([id, title]) => (
          <button
            key={id}
            id={`settings-group-${id}`}
            type="button"
            class="nav-btn settings-menu-row"
            onClick={() => {
              groupScroll.current = window.scrollY;
              setGroup(id);
            }}
          >
            <span>
              {t(title)}
              {summaries[id] && <small>{summaries[id]}</small>}
            </span>
            <span aria-hidden="true">›</span>
          </button>
        ))}
    </section>
  );

  return { group, menu, closeGroup };
}
