import {
  Badge,
  Button,
  Caption1,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  SplitButton,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
  type MenuButtonProps,
} from '@fluentui/react-components';
import { ArrowImport20Regular, Delete16Regular, Delete20Regular, Link20Regular, MusicNote220Regular, Video20Regular, VideoClip24Regular, SplitVertical20Regular } from '@fluentui/react-icons';
import { type DragEvent, useState } from 'react';
import type { ImportMode, MediaItem } from '../../../shared/api';
import { useI18n } from '../i18n';
import { useShellStyles } from '../styles';
import { formatFps } from './common';

const useStyles = makeStyles({
  list: { flexGrow: 1, overflowY: 'auto', padding: `0 ${tokens.spacingHorizontalXS} ${tokens.spacingVerticalS}`, display: 'flex', flexDirection: 'column', gap: '2px' },
  dropActive: { outline: `2px dashed ${tokens.colorBrandStroke1}`, outlineOffset: '-4px' },
  item: {
    display: 'grid',
    gridTemplateColumns: '20px 1fr',
    columnGap: tokens.spacingHorizontalS,
    alignItems: 'start',
    textAlign: 'left',
    width: '100%',
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalS}`,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: 'transparent',
    color: tokens.colorNeutralForeground1,
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover },
  },
  selected: {
    backgroundColor: tokens.colorSubtleBackgroundSelected,
    boxShadow: `inset 3px 0 0 ${tokens.colorBrandBackground}`,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundSelected },
  },
  icon: { color: tokens.colorNeutralForeground3, paddingTop: '1px' },
  iconActive: { color: tokens.colorBrandForeground1 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: tokens.fontSizeBase300 },
  meta: { color: tokens.colorNeutralForeground3, fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase100 },
  /** A row with its remove button, shown on hover or focus (always for missing media). */
  row: {
    position: 'relative',
    ':hover .aulve-row-action': { opacity: 1 },
    ':focus-within .aulve-row-action': { opacity: 1 },
  },
  withAction: { paddingRight: '32px' },
  action: { position: 'absolute', top: '6px', right: '4px', opacity: 0, transitionProperty: 'opacity', transitionDuration: tokens.durationFast },
  actionShown: { opacity: 1 },
});

export interface MediaPanelProps {
  items: MediaItem[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onImport: (mode: ImportMode) => void;
  /** Opens the download-from-link dialog. */
  onImportUrl: () => void;
  onDropFiles: (paths: string[]) => void;
  /** Compare the active media (the original) with this one (the replica); offered on right click. */
  onCompare?: (replicaId: string) => void;
  /** Remove a media from the project (asks first). */
  onRemove?: (id: string) => void;
}

export function MediaPanel({ items, activeId, onSelect, onImport, onImportUrl, onDropFiles, onCompare, onRemove }: MediaPanelProps) {
  const active = items.find((m) => m.ref.id === activeId);
  const canCompare = (m: MediaItem) => onCompare && active && m.ref.id !== active.ref.id && active.summary?.hasVideo && m.summary?.hasVideo;
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const [dragging, setDragging] = useState(false);

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => window.aulve.media.pathForFile(f))
      .filter(Boolean);
    if (paths.length > 0) onDropFiles(paths);
  };

  return (
    <>
      <div className={shell.panelHeader}>
        <span className={shell.panelTitle}>
          {t('media.title')}
          {items.length > 0 && <span className={shell.count}>{items.length}</span>}
        </span>
        <Menu positioning="below-end">
          <MenuTrigger disableButtonEnhancement>
            {(triggerProps: MenuButtonProps) => (
              <SplitButton size="small" icon={<ArrowImport20Regular />} menuButton={triggerProps} primaryActionButton={{ onClick: () => onImport('link') }} data-testid="import-media">
                {t('media.import')}
              </SplitButton>
            )}
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem onClick={() => onImport('link')}>{t('media.importLink')}</MenuItem>
              <MenuItem onClick={() => onImport('copy')}>{t('media.importCopy')}</MenuItem>
              <MenuDivider />
              <MenuItem icon={<Link20Regular />} onClick={onImportUrl} data-testid="import-url">
                {t('media.importUrl')}
              </MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
      </div>
      <div
        className={mergeClasses(styles.list, dragging && styles.dropActive)}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        data-testid="media-list"
      >
        {items.length === 0 && (
          <div className={shell.empty}>
            <VideoClip24Regular className={shell.emptyIcon} />
            <Caption1>{t('media.empty')}</Caption1>
          </div>
        )}
        {items.map((m) => (
          <div key={m.ref.id} className={styles.row}>
          <Menu openOnContext>
            <MenuTrigger disableButtonEnhancement>
          <button
            type="button"
            className={mergeClasses(styles.item, m.ref.id === activeId && styles.selected, onRemove && styles.withAction)}
            onClick={() => onSelect(m.ref.id)}
            title={m.absPath}
            aria-current={m.ref.id === activeId ? 'true' : undefined}
            data-testid={`media-item-${m.ref.id}`}
          >
            <span className={mergeClasses(styles.icon, m.ref.id === activeId && styles.iconActive)}>{m.summary && !m.summary.hasVideo ? <MusicNote220Regular /> : <Video20Regular />}</span>
            <span style={{ minWidth: 0 }}>
              <div className={styles.name}>{m.ref.label ?? m.ref.path}</div>
              <div className={styles.meta}>
                {m.ref.id}
                {m.summary?.width ? ` · ${m.summary.width}×${m.summary.height}` : ''}
                {m.summary?.nominalFps && !m.summary.vfr ? ` · ${formatFps(m.summary.nominalFps)} fps` : ''}
                {m.summary?.vfr ? ` · ${t('media.vfr')}` : ''}
                {m.summary?.frameCount ? ` · ${t('media.frames', { n: String(m.summary.frameCount) })}` : ''}
              </div>
              {m.status !== 'ok' && (
                <Badge appearance="tint" color={m.status === 'missing' ? 'danger' : 'warning'} size="small">
                  {m.status === 'missing' ? t('media.missing') : t('media.unanalyzed')}
                </Badge>
              )}
            </span>
          </button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                {canCompare(m) ? (
                  <MenuItem icon={<SplitVertical20Regular />} onClick={() => onCompare!(m.ref.id)} data-testid={`media-compare-${m.ref.id}`}>
                    {t('media.compareWith', { original: active!.ref.id, replica: m.ref.id })}
                  </MenuItem>
                ) : (
                  <MenuItem disabled>{t(active && active.ref.id === m.ref.id ? 'media.compareHintActive' : 'media.compareHint')}</MenuItem>
                )}
                {onRemove && (
                  <>
                    <MenuDivider />
                    <MenuItem icon={<Delete20Regular />} onClick={() => onRemove(m.ref.id)} data-testid={`media-remove-menu-${m.ref.id}`}>
                      {t('del.menu.media')}
                    </MenuItem>
                  </>
                )}
              </MenuList>
            </MenuPopover>
          </Menu>
          {onRemove && (
            <Tooltip content={t('del.menu.media')} relationship="label">
              <Button
                size="small"
                appearance="subtle"
                icon={<Delete16Regular />}
                className={mergeClasses('aulve-row-action', styles.action, m.status === 'missing' && styles.actionShown)}
                onClick={() => onRemove(m.ref.id)}
                data-testid={`media-remove-${m.ref.id}`}
              />
            </Tooltip>
          )}
          </div>
        ))}
      </div>
    </>
  );
}
