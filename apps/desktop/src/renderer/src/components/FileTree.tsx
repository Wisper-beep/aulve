/**
 * The project folder as a tree (docs/01-DESIGN.md section 18, workspace). Folders open one level at
 * a time; hidden entries (.aulve, .git) are left out. A media file of the project opens in a tab on a
 * click; a media file not yet in the project is added in place on a double click; a brief opens in
 * the briefs view; any other file opens with the system's app on a double click.
 */
import { Caption1, Menu, MenuItem, MenuList, MenuPopover, MenuTrigger, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import {
  ArrowClockwise16Regular,
  Braces20Regular,
  ChevronDown16Regular,
  ChevronRight16Regular,
  Delete20Regular,
  Document20Regular,
  DocumentText20Regular,
  Folder20Regular,
  FolderOpen20Regular,
  Image20Regular,
  MusicNote220Regular,
  Video20Regular,
} from '@fluentui/react-icons';
import { type KeyboardEvent, type ReactElement, useCallback, useEffect, useMemo, useState } from 'react';
import type { DeleteTarget, MediaItem, ProjectEntry } from '../../../shared/api';
import { useI18n } from '../i18n';
import { useShellStyles } from '../styles';

const VIDEO = new Set(['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mxf', 'ts', 'mts', 'm2ts', 'ogv']);
const AUDIO = new Set(['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus']);
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg']);
const ext = (name: string) => name.split('.').pop()?.toLowerCase() ?? '';
export const isMediaFile = (name: string) => VIDEO.has(ext(name)) || AUDIO.has(ext(name));
/** The brief id of a brief file (briefs/b-0001.brief.json), or null. */
export const briefIdOf = (path: string) => /^briefs\/(b-\d+)\.brief\.json$/.exec(path)?.[1] ?? null;

const useStyles = makeStyles({
  tree: { flexGrow: 1, overflowY: 'auto', padding: `0 ${tokens.spacingHorizontalXS} ${tokens.spacingVerticalS}`, minHeight: 0 },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    width: '100%',
    height: '26px',
    paddingRight: tokens.spacingHorizontalS,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: 'transparent',
    color: tokens.colorNeutralForeground2,
    cursor: 'pointer',
    textAlign: 'left',
    fontSize: tokens.fontSizeBase200,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover, color: tokens.colorNeutralForeground1 },
    ':focus-visible': { outline: `2px solid ${tokens.colorStrokeFocus2}`, outlineOffset: '-2px' },
  },
  focused: { backgroundColor: tokens.colorSubtleBackgroundSelected, color: tokens.colorNeutralForeground1 },
  open: { boxShadow: `inset 2px 0 0 ${tokens.colorBrandBackground}`, color: tokens.colorNeutralForeground1 },
  chevron: { width: '16px', flexShrink: 0, display: 'flex', color: tokens.colorNeutralForeground3 },
  icon: { flexShrink: 0, display: 'flex', color: tokens.colorNeutralForeground3, fontSize: '16px' },
  iconMedia: { color: tokens.colorBrandForeground1 },
  iconFolder: { color: tokens.colorPaletteMarigoldForeground2 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexGrow: 1, minWidth: 0 },
  dim: { opacity: 0.6 },
  tag: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3, flexShrink: 0 },
  refresh: {
    display: 'flex',
    padding: '4px',
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    background: 'transparent',
    color: tokens.colorNeutralForeground3,
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover, color: tokens.colorNeutralForeground1 },
  },
});

export interface FileTreeProps {
  projectDir: string;
  projectName: string;
  media: MediaItem[];
  /** The media open on screen (its file is marked). */
  activeMediaId: string | null;
  /** Values that change whenever files may have changed (the project, briefs, annotations, results); fixed length. */
  refreshKey: readonly unknown[];
  onOpenMedia: (id: string) => void;
  /** A media file that is not in the project yet: add it in place. */
  onAddMedia: (absPath: string) => void;
  onOpenBrief: (id: string) => void;
  onOpenFile: (path: string) => void;
  /** Delete what a row is (right click, or the Delete key); the main process says what that means. */
  onDelete?: (target: DeleteTarget) => void;
}

function iconFor(entry: ProjectEntry, expanded: boolean): ReactElement {
  if (entry.kind === 'dir') return expanded ? <FolderOpen20Regular /> : <Folder20Regular />;
  const e = ext(entry.name);
  if (VIDEO.has(e)) return <Video20Regular />;
  if (AUDIO.has(e)) return <MusicNote220Regular />;
  if (IMAGE.has(e)) return <Image20Regular />;
  if (e === 'json' || e === 'jsonl') return <Braces20Regular />;
  if (e === 'md' || e === 'txt') return <DocumentText20Regular />;
  return <Document20Regular />;
}

const storageKey = (dir: string) => `aulve.tree.expanded:${dir}`;

export function FileTree({ projectDir, projectName, media, activeMediaId, refreshKey, onOpenMedia, onAddMedia, onOpenBrief, onOpenFile, onDelete }: FileTreeProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const [children, setChildren] = useState<Map<string, ProjectEntry[]>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey(projectDir)) ?? 'null') as unknown;
      if (Array.isArray(saved)) return new Set(saved.filter((x): x is string => typeof x === 'string'));
    } catch {
      // unreadable: start fresh
    }
    return new Set(['', 'media']);
  });
  const [focused, setFocused] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const byPath = useMemo(() => new Map(media.map((m) => [m.ref.path, m])), [media]);

  const load = useCallback(async (dirs: string[]) => {
    const results = await Promise.all(dirs.map(async (d) => [d, await window.aulve.project.listDir(d)] as const));
    setChildren((prev) => {
      const next = new Map(prev);
      for (const [d, r] of results) {
        if (r.ok) next.set(d, r.value);
        else next.delete(d);
      }
      return next;
    });
    const failed = results.find(([d, r]) => !r.ok && d === '');
    setError(failed && !failed[1].ok ? `${failed[1].error.code}: ${failed[1].error.message}` : null);
  }, []);

  // Reload every open folder when files may have changed.
  useEffect(() => {
    void load(['', ...[...expanded].filter((p) => p !== '')]);
  }, [...refreshKey, projectDir]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else {
        next.add(path);
        void load([path]);
      }
      localStorage.setItem(storageKey(projectDir), JSON.stringify([...next]));
      return next;
    });
  };

  const sep = projectDir.includes('\\') ? '\\' : '/';
  const absOf = (path: string) => [projectDir.replace(/[\\/]+$/, ''), ...path.split('/')].join(sep);

  /** What a row does: single click (folders, project media) and double click / Enter (everything). */
  const activate = (entry: ProjectEntry, how: 'click' | 'open') => {
    setFocused(entry.path);
    if (entry.kind === 'dir') return how === 'click' && toggle(entry.path);
    const m = byPath.get(entry.path);
    if (m) return onOpenMedia(m.ref.id);
    if (how !== 'open') return;
    const brief = briefIdOf(entry.path);
    if (brief) return onOpenBrief(brief);
    if (isMediaFile(entry.name)) return onAddMedia(absOf(entry.path));
    onOpenFile(entry.path);
  };

  /** A row with "Delete…" on right click. */
  const withDelete = (key: string, el: ReactElement, target: DeleteTarget, label: string) =>
    onDelete ? (
      <Menu key={key} openOnContext>
        <MenuTrigger disableButtonEnhancement>{el}</MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem icon={<Delete20Regular />} onClick={() => onDelete(target)} data-testid="tree-delete">
              {label}
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>
    ) : (
      el
    );

  const rows: ReactElement[] = [];
  const walk = (dir: string, depth: number) => {
    for (const entry of children.get(dir) ?? []) {
      const isOpen = entry.kind === 'dir' && expanded.has(entry.path);
      const m = entry.kind === 'file' ? byPath.get(entry.path) : undefined;
      const looseMedia = entry.kind === 'file' && !m && isMediaFile(entry.name);
      const row = (
        <button
          key={entry.path}
          type="button"
          className={mergeClasses(styles.row, focused === entry.path && styles.focused, m && m.ref.id === activeMediaId && styles.open)}
          style={{ paddingLeft: `${4 + depth * 12}px` }}
          onClick={() => activate(entry, 'click')}
          onDoubleClick={() => activate(entry, 'open')}
          onKeyDown={(e: KeyboardEvent) => {
            if (e.key === 'Enter') activate(entry, 'open');
            if (e.key === 'Delete' && onDelete) {
              // The tree's, not the selected annotation's (the window's Delete key).
              e.preventDefault();
              e.stopPropagation();
              onDelete({ kind: 'path', path: entry.path });
            }
            if (entry.kind === 'dir' && ((e.key === 'ArrowRight' && !isOpen) || (e.key === 'ArrowLeft' && isOpen))) toggle(entry.path);
          }}
          aria-expanded={entry.kind === 'dir' ? isOpen : undefined}
          data-testid="tree-row"
          data-path={entry.path}
          data-media={m?.ref.id}
        >
          <span className={styles.chevron}>{entry.kind === 'dir' ? isOpen ? <ChevronDown16Regular /> : <ChevronRight16Regular /> : null}</span>
          <span className={mergeClasses(styles.icon, entry.kind === 'dir' && styles.iconFolder, m && styles.iconMedia)}>{iconFor(entry, isOpen)}</span>
          <span className={mergeClasses(styles.name, looseMedia && styles.dim)}>{entry.name}</span>
          {m && <span className={styles.tag}>{m.ref.id}</span>}
        </button>
      );
      const shown = looseMedia ? (
        <Tooltip key={entry.path} content={t('files.addHint')} relationship="description">
          {row}
        </Tooltip>
      ) : row;
      rows.push(withDelete(entry.path, shown, { kind: 'path', path: entry.path }, m ? t('del.menu.media') : t('del.menu')));
      if (isOpen) walk(entry.path, depth + 1);
    }
  };
  walk('', 1);

  // Media of the project that live outside its folder.
  const outside = media.filter((m) => /^([a-zA-Z]:|[\\/])/.test(m.ref.path));

  return (
    <>
      <div className={shell.panelHeader}>
        <span className={shell.panelTitle} title={projectDir}>
          {projectName}
        </span>
        <Tooltip content={t('files.refresh')} relationship="label">
          <button type="button" className={mergeClasses(styles.refresh, 'aulve-press')} onClick={() => void load(['', ...expanded])} data-testid="tree-refresh">
            <ArrowClockwise16Regular />
          </button>
        </Tooltip>
      </div>
      <div className={styles.tree} role="tree" data-testid="file-tree">
        {error && <Caption1 style={{ padding: '4px 8px', color: tokens.colorPaletteRedForeground1 }}>{error}</Caption1>}
        {rows}
        {outside.length > 0 && (
          <>
            <Caption1 style={{ display: 'block', padding: '8px 8px 2px', color: tokens.colorNeutralForeground3 }}>{t('files.outside')}</Caption1>
            {outside.map((m) =>
              withDelete(
                m.ref.id,
              <button
                key={m.ref.id}
                type="button"
                className={mergeClasses(styles.row, m.ref.id === activeMediaId && styles.open)}
                style={{ paddingLeft: '20px' }}
                onClick={() => onOpenMedia(m.ref.id)}
                title={m.absPath}
                data-testid="tree-outside"
                data-media={m.ref.id}
              >
                <span className={mergeClasses(styles.icon, styles.iconMedia)}>{m.summary && !m.summary.hasVideo ? <MusicNote220Regular /> : <Video20Regular />}</span>
                <span className={styles.name}>{m.ref.label ?? m.absPath.split(/[\\/]/).pop()}</span>
                <span className={styles.tag}>{m.ref.id}</span>
              </button>,
                { kind: 'media', id: m.ref.id },
                t('del.menu.media'),
              ),
            )}
          </>
        )}
      </div>
    </>
  );
}
