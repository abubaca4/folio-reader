import type { ComponentChildren, Ref } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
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
      ['shortcuts', 'settings.shortcuts'],
    ],
  },
  {
    id: 'parser',
    title: 'settings.parser',
    groups: null,
  },
  {
    id: 'device',
    title: 'settings.mobileDevice',
    inline: 'cache',
    groups: [['service', 'settings.serviceDataTitle']],
  },
  {
    id: 'general',
    title: 'settings.mobileGeneral',
    inline: 'language',
    groups: [['advanced', 'settings.mobileAdvanced']],
  },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];
type GroupList = NonNullable<(typeof SECTIONS)[number]['groups']>;
export type SettingsGroup = GroupList[number][0] | 'parser';
export type SettingsInlineGroup = Extract<(typeof SECTIONS)[number], { inline: string }>['inline'];

type SettingsSummaries = Partial<Record<SettingsGroup | SettingsInlineGroup, string>>;
type SettingsSection = (typeof SECTIONS)[number];

function useSettingsFocus(
  isMobile: boolean,
  section: SectionId | null,
  group: SettingsGroup | null
) {
  const heading = useRef<HTMLHeadingElement>(null);
  const restore = useRef<{ id: string; scrollY: number } | null>(null);

  useLayoutEffect(() => {
    const destination = restore.current;
    restore.current = null;
    if (!section && !group && !destination) return;
    const focus = destination ? document.getElementById(destination.id) : heading.current;
    focus?.focus({ preventScroll: true });
    window.scrollTo(0, destination?.scrollY ?? 0);
  }, [isMobile, section, group]);

  return { heading, restore };
}

function useSettingsBack(
  isMobile: boolean,
  section: SectionId | null,
  group: SettingsGroup | null,
  closeSection: () => void,
  closeGroup: () => void
) {
  useOverlayBackHandler(Boolean(isMobile ? section : group), isMobile ? closeSection : closeGroup);
  useOverlayBackHandler(isMobile && Boolean(group) && group !== 'parser', closeGroup);

  const goBack = group ? closeGroup : closeSection;
  const showBack = isMobile ? Boolean(section) : Boolean(group && group !== 'parser');
  useLayoutEffect(() => {
    if (!showBack && group !== 'parser') return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) goBack();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [showBack, group, goBack]);

  return { goBack, showBack };
}

export function useSettingsMenu(isMobile: boolean, summaries: SettingsSummaries, version: string) {
  const { t } = useI18n();
  const [selectedSection, setSection] = useState<SectionId | null>(null);
  const [selectedGroup, setGroup] = useState<SettingsGroup | null>(null);
  const section = selectedSection ?? (isMobile ? null : 'text');
  const group = section === 'parser' ? 'parser' : selectedGroup;
  const sectionInfo = SECTIONS.find((entry) => entry.id === section);
  const inlineGroup = !group && sectionInfo && 'inline' in sectionInfo ? sectionInfo.inline : null;
  const { heading, restore } = useSettingsFocus(isMobile, selectedSection, group);
  const sectionScroll = useRef(0);
  const groupScroll = useRef(0);

  const closeSection = () => {
    if (selectedSection)
      restore.current = {
        id: `settings-section-${selectedSection}`,
        scrollY: sectionScroll.current,
      };
    setGroup(null);
    setSection(null);
  };
  const closeGroup = () => {
    if (group === 'parser') {
      closeSection();
      return;
    }
    if (group) restore.current = { id: `settings-group-${group}`, scrollY: groupScroll.current };
    setGroup(null);
  };
  const { goBack, showBack } = useSettingsBack(isMobile, section, group, closeSection, closeGroup);

  const selectSection = (id: SectionId) => {
    if (section === id) {
      if (group !== 'parser') closeGroup();
      return;
    }
    sectionScroll.current = window.scrollY;
    setGroup(null);
    setSection(id);
  };
  const selectGroup = (sectionId: SectionId, groupId: SettingsGroup) => {
    setSection(sectionId);
    groupScroll.current = window.scrollY;
    setGroup(groupId);
  };

  const sectionList = (
    <SettingsSectionList
      activeSection={isMobile ? null : section}
      onSelect={selectSection}
      summaries={summaries}
    />
  );
  const sidebar = !isMobile && (
    <nav class="card settings-sidebar" aria-labelledby="settings-sidebar-heading">
      <h1 id="settings-sidebar-heading">{t('nav.settings')}</h1>
      {sectionList}
      <SettingsVersion version={version} />
    </nav>
  );
  const menu = (fields: ComponentChildren) => (
    <section class="card settings-menu" data-testid="settings-menu">
      <SettingsPanelHeader
        heading={heading}
        isMobile={isMobile}
        section={sectionInfo}
        group={group}
        onBack={showBack ? goBack : undefined}
        version={sectionInfo ? undefined : version}
      />
      {!sectionInfo && sectionList}
      {fields}
      {!group && sectionInfo && (
        <SettingsGroupList section={sectionInfo} onSelect={selectGroup} summaries={summaries} />
      )}
    </section>
  );
  return { group, inlineGroup, menu, sidebar, closeGroup };
}

function SettingsSectionList({
  activeSection,
  onSelect,
  summaries,
}: {
  activeSection: SectionId | null;
  onSelect: (id: SectionId) => void;
  summaries: SettingsSummaries;
}) {
  const { t } = useI18n();
  return SECTIONS.map((section) => (
    <SettingsMenuRow
      key={section.id}
      id={`settings-section-${section.id}`}
      title={t(section.title)}
      summary={
        'inline' in section
          ? summaries[section.inline]
          : section.id !== 'appearance' && section.groups
            ? summaries[section.groups[0][0]]
            : undefined
      }
      active={activeSection === section.id}
      onClick={() => onSelect(section.id)}
    />
  ));
}

function SettingsGroupList({
  section,
  onSelect,
  summaries,
}: {
  section: SettingsSection;
  onSelect: (section: SectionId, group: SettingsGroup) => void;
  summaries: SettingsSummaries;
}) {
  const { t } = useI18n();
  return section.groups?.map(([id, title]) => (
    <SettingsMenuRow
      key={id}
      id={`settings-group-${id}`}
      title={t(title)}
      summary={summaries[id]}
      onClick={() => onSelect(section.id, id)}
    />
  ));
}

function SettingsMenuRow({
  id,
  title,
  summary,
  active,
  onClick,
}: {
  id: string;
  title: string;
  summary?: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      id={id}
      type="button"
      class={`nav-btn settings-menu-row${active ? ' nav-btn-active' : ''}`}
      aria-current={active ? 'true' : undefined}
      onClick={onClick}
    >
      <span>
        {title}
        {summary && <small>{summary}</small>}
      </span>
      <span aria-hidden="true">›</span>
    </button>
  );
}

function SettingsPanelHeader({
  heading,
  isMobile,
  section,
  group,
  onBack,
  version,
}: {
  heading: Ref<HTMLHeadingElement>;
  isMobile: boolean;
  section: SettingsSection | undefined;
  group: SettingsGroup | null;
  onBack?: () => void;
  version?: string;
}) {
  const { t } = useI18n();
  const Heading = isMobile ? 'h1' : 'h2';
  const groupTitle = section?.groups?.find(([id]) => id === group)?.[1];
  const title = t(groupTitle ?? section?.title ?? 'nav.settings');

  return (
    <div class="library-header-row">
      {onBack && (
        <button
          type="button"
          class="nav-btn settings-menu-back"
          aria-label={t('settings.mobileBack')}
          data-testid="settings-menu-back"
          onClick={onBack}
        >
          ←
        </button>
      )}
      <Heading ref={heading} tabIndex={-1} id="settings-panel-heading">
        {title}
      </Heading>
      {version && <SettingsVersion version={version} />}
    </div>
  );
}

function SettingsVersion({ version }: { version: string }) {
  const { t } = useI18n();

  return (
    <span class="badge" data-testid="settings-app-version">
      {`${t('app.name')} v${version}`}
    </span>
  );
}
