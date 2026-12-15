/**
 * The window's single top bar, VS Code style (docs/01-DESIGN.md section 18): the logo, a menu bar
 * (File, View, Help), the project switcher in the middle, the main action on the right, and room for
 * the system's window buttons (Electron's title bar overlay, measured with the CSS
 * titlebar-area-* variables). The empty parts of the bar drag the window.
 */
import { Menu, MenuDivider, MenuGroup, MenuGroupHeader, MenuItem, MenuItemCheckbox, MenuList, MenuPopover, MenuTrigger, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowImport20Regular, Dismiss20Regular, Folder20Regular, FolderAdd20Regular, FolderOpen20Regular, Link20Regular, LocalLanguage20Regular, SignOut20Regular, WeatherMoon20Regular, WeatherSunny20Regular } from '@fluentui/react-icons';
import { type ReactNode, useEffect, useState } from 'react';
import type { ImportMode, OpenProject, Result, Settings, SidePanel } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';
import { HelpMenu } from './Diagnostics';

const useStyles = makeStyles({
  bar: {
    gridArea: 'cmd',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
    alignItems: 'center',
    height: '100%',
    // Room for the window buttons: macOS's on the left, Windows' and Linux's on the right.
    paddingLeft: 'max(env(titlebar-area-x, 0px), 8px)',
    paddingRight: 'calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 8px)',
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground3,
    minWidth: 0,
  },
  left: { display: 'flex', alignItems: 'center', gap: '2px', minWidth: 0 },
  center: { display: 'flex', justifyContent: 'center', minWidth: 0 },
  right: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: tokens.spacingHorizontalS, minWidth: 0 },
  logo: { display: 'block', flexShrink: 0, margin: `0 ${tokens.spacingHorizontalS} 0 ${tokens.spacingHorizontalXS}` },
  menu: {
    height: '28px',
    padding: `0 ${tokens.spacingHorizontalS}`,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    background: 'transparent',
    color: tokens.colorNeutralForeground2,
    fontFamily: 'inherit',
    fontSize: tokens.fontSizeBase300,
    cursor: 'default',
    whiteSpace: 'nowrap',
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover, color: tokens.colorNeutralForeground1 },
    ':focus-visible': { outline: `2px solid ${tokens.colorStrokeFocus2}` },
  },
  menuOpen: { backgroundColor: tokens.colorSubtleBackgroundSelected, color: tokens.colorNeutralForeground1 },
  key: { textDecorationLine: 'underline', textUnderlineOffset: '2px' },
  shortcut: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
});

type MenuName = 'file' | 'view' | 'help';
const MNEMONICS: Record<string, MenuName> = { f: 'file', v: 'view', h: 'help' };

export interface TitleBarProps {
  logo: string;
  settings: Settings;
  onSettings: (s: Settings) => void;
  project: OpenProject | null;
  onResult: (p: Promise<Result<OpenProject> | null>) => Promise<void>;
  /** The project switcher shown in the middle. */
  projectSwitcher: ReactNode;
  /** The main action (send to agent). */
  action: ReactNode;
  onImport: (mode: ImportMode) => void;
  onImportUrl: () => void;
  /** Close the tab on screen, if any. */
  onCloseTab: (() => void) | null;
  panel: SidePanel | null;
  onPanel: (panel: SidePanel) => void;
  onToggleTheme: () => void;
  onToggleLanguage: () => void;
}

/** A menu title such as "File(F)", with its access key underlined (Alt+F opens it). */
function MenuTitle({ text, accessKey }: { text: string; accessKey: string }) {
  const styles = useStyles();
  return (
    <>
      {text}(<span className={styles.key}>{accessKey}</span>)
    </>
  );
}

export function TitleBar(p: TitleBarProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const [open, setOpen] = useState<MenuName | null>(null);
  const recent = p.settings.recentProjects.filter((dir) => dir !== p.project?.dir).slice(0, 8);

  // Alt+F / Alt+V / Alt+H open the menus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const name = MNEMONICS[e.key.toLowerCase()];
      if (!name) return;
      e.preventDefault();
      setOpen(name);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const trigger = (name: MenuName, label: MessageKey, key: string) => (
    <MenuTrigger disableButtonEnhancement>
      <button type="button" className={mergeClasses(styles.menu, open === name && styles.menuOpen)} data-testid={`menubar-${name}`}>
        <MenuTitle text={t(label)} accessKey={key} />
      </button>
    </MenuTrigger>
  );
  const menuProps = (name: MenuName) => ({
    open: open === name,
    onOpenChange: (_e: unknown, d: { open: boolean }) => setOpen(d.open ? name : (o: MenuName | null) => (o === name ? null : o)),
    // Moving the pointer to a neighbouring title switches menus, as in a menu bar.
    positioning: 'below-start' as const,
  });

  return (
    <header className={mergeClasses(styles.bar, 'aulve-drag')} data-testid="title-bar">
      <div className={styles.left}>
        <img src={p.logo} alt="Aulve" title="Aulve" width={20} height={20} className={styles.logo} />

        <Menu {...menuProps('file')}>
          {trigger('file', 'menubar.file', 'F')}
          <MenuPopover>
            <MenuList>
              <MenuItem icon={<FolderAdd20Regular />} onClick={() => void p.onResult(window.aulve.project.createInteractive())}>
                {t('cmd.newProject')}…
              </MenuItem>
              <MenuItem icon={<FolderOpen20Regular />} onClick={() => void p.onResult(window.aulve.project.openInteractive())}>
                {t('cmd.openProject')}…
              </MenuItem>
              {recent.length > 0 && (
                <MenuGroup>
                  <MenuGroupHeader>{t('welcome.recent')}</MenuGroupHeader>
                  {recent.map((dir) => (
                    <MenuItem key={dir} title={dir} onClick={() => void p.onResult(window.aulve.project.open(dir))}>
                      {dir.split(/[\\/]/).filter(Boolean).pop() ?? dir}
                    </MenuItem>
                  ))}
                </MenuGroup>
              )}
              {p.project && (
                <MenuItem icon={<Folder20Regular />} onClick={() => p.project && void window.aulve.project.reveal(p.project.dir)}>
                  {t('inspector.reveal')}
                </MenuItem>
              )}
              <MenuDivider />
              <MenuItem icon={<ArrowImport20Regular />} disabled={!p.project} onClick={() => p.onImport('link')} data-testid="menubar-import">
                {t('media.importLink')}…
              </MenuItem>
              <MenuItem disabled={!p.project} onClick={() => p.onImport('copy')}>
                {t('media.importCopy')}…
              </MenuItem>
              <MenuItem icon={<Link20Regular />} disabled={!p.project} onClick={p.onImportUrl}>
                {t('media.importUrl')}…
              </MenuItem>
              <MenuDivider />
              <MenuItem icon={<Dismiss20Regular />} disabled={!p.onCloseTab} onClick={() => p.onCloseTab?.()} secondaryContent={<span className={styles.shortcut}>Ctrl+W</span>}>
                {t('menubar.closeTab')}
              </MenuItem>
              <MenuItem icon={<SignOut20Regular />} onClick={() => window.close()}>
                {t('menubar.quit')}
              </MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>

        <Menu
          {...menuProps('view')}
          checkedValues={{ panel: p.panel ? [p.panel] : [], motion: p.settings.motion === 'reduced' ? ['reduced'] : [] }}
          onCheckedValueChange={(_e, d) => {
            if (d.name === 'motion') void window.aulve.settings.update({ motion: d.checkedItems.includes('reduced') ? 'reduced' : 'system' }).then(p.onSettings);
          }}
        >
          {trigger('view', 'menubar.view', 'V')}
          <MenuPopover>
            <MenuList>
              <MenuItem disabled={!p.project} onClick={() => p.onPanel('media')} data-testid="menubar-view-files">
                {t('nav.files')}
              </MenuItem>
              <MenuItem disabled={!p.project} onClick={() => p.onPanel('annotations')} data-testid="menubar-view-annotations">
                {t('nav.annotations')}
              </MenuItem>
              <MenuItem disabled={!p.project} onClick={() => p.onPanel('briefs')}>
                {t('nav.briefs')}
              </MenuItem>
              <MenuItem disabled={!p.project} onClick={() => p.onPanel('pieces')} data-testid="menubar-view-pieces">
                {t('nav.pieces')}
              </MenuItem>
              <MenuDivider />
              <MenuItem icon={p.settings.theme === 'dark' ? <WeatherSunny20Regular /> : <WeatherMoon20Regular />} onClick={p.onToggleTheme} data-testid="cmd-theme">
                {p.settings.theme === 'dark' ? t('cmd.themeLight') : t('cmd.themeDark')}
              </MenuItem>
              <MenuItem icon={<LocalLanguage20Regular />} onClick={p.onToggleLanguage} data-testid="cmd-language">
                {t('cmd.language')}
              </MenuItem>
              <MenuDivider />
              <MenuItemCheckbox name="motion" value="reduced" data-testid="menu-motion">
                {t('help.reduceMotion')}
              </MenuItemCheckbox>
            </MenuList>
          </MenuPopover>
        </Menu>

        <HelpMenu
          settings={p.settings}
          onSettings={p.onSettings}
          hasProject={p.project !== null}
          open={open === 'help'}
          onOpenChange={(o) => setOpen(o ? 'help' : (cur) => (cur === 'help' ? null : cur))}
          trigger={
            <button type="button" className={mergeClasses(styles.menu, open === 'help' && styles.menuOpen)} data-testid="cmd-help">
              <MenuTitle text={t('menubar.help')} accessKey="H" />
            </button>
          }
        />
      </div>
      <div className={styles.center}>{p.projectSwitcher}</div>
      <div className={styles.right}>{p.action}</div>
    </header>
  );
}
