/**
 * Pieces in the side panel (docs/01-DESIGN.md section 9.2): the project's template folders, and a
 * menu to make a new one from a built-in template.
 */
import { Button, Caption1, Menu, MenuItem, MenuList, MenuPopover, MenuTrigger, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Add16Regular, MoviesAndTv24Regular, Warning16Regular } from '@fluentui/react-icons';
import { localize, parseFps } from '@aulve/core';
import type { PieceView, TemplateInfo } from '../../../shared/api';
import { useI18n } from '../i18n';
import { useShellStyles } from '../styles';

const useStyles = makeStyles({
  panel: { display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1 },
  list: { display: 'flex', flexDirection: 'column', overflowY: 'auto', padding: `0 ${tokens.spacingHorizontalXS}` },
  item: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalXXS,
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalS}`,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    background: 'none',
    color: tokens.colorNeutralForeground1,
    textAlign: 'left',
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
  },
  itemActive: {
    backgroundColor: tokens.colorSubtleBackgroundSelected,
    boxShadow: `inset 3px 0 0 ${tokens.colorBrandBackground}`,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundSelected },
  },
  top: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexGrow: 1, minWidth: 0 },
  mono: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground3 },
  bad: { display: 'inline-flex', alignItems: 'center', gap: '2px', color: tokens.colorPaletteRedForeground1 },
  warn: { display: 'inline-flex', alignItems: 'center', gap: '2px', color: tokens.colorPaletteYellowForeground1 },
  templateDesc: { color: tokens.colorNeutralForeground3, display: 'block', maxWidth: '280px', whiteSpace: 'normal' },
});

export function formatText(format: PieceView['format']): string {
  if (!format) return '';
  const [n, d] = parseFps(format.fps);
  const seconds = (format.durationInFrames * d) / n;
  return `${format.width}×${format.height} · ${d === 1 ? n : (n / d).toFixed(2)} fps · ${seconds.toFixed(1)} s`;
}

export function PiecesPanel({ pieces, templates, activeId, onOpen, onCreate }: { pieces: PieceView[]; templates: TemplateInfo[]; activeId: string | null; onOpen: (id: string) => void; onCreate: (template: string) => void }) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t, language } = useI18n();
  return (
    <div className={styles.panel} data-testid="pieces-panel">
      <div className={shell.panelHeader}>
        <span className={shell.panelTitle}>
          {t('pieces.title')}
          {pieces.length > 0 && <span className={shell.count}>{pieces.length}</span>}
        </span>
        <Menu positioning="below-end">
          <MenuTrigger disableButtonEnhancement>
            <Button size="small" icon={<Add16Regular />} data-testid="pieces-new">
              {t('pieces.new')}
            </Button>
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              {templates.length === 0 && <MenuItem disabled>{t('pieces.noTemplates')}</MenuItem>}
              {templates.map((tpl) => (
                <MenuItem key={tpl.template} onClick={() => onCreate(tpl.template)} data-testid={`pieces-new-${tpl.template}`}>
                  <Text weight="semibold">{localize(tpl.name, language)}</Text>
                  <Caption1 className={styles.templateDesc}>
                    {formatText(tpl.format)}
                    {tpl.description ? ` · ${localize(tpl.description, language)}` : ''}
                  </Caption1>
                </MenuItem>
              ))}
            </MenuList>
          </MenuPopover>
        </Menu>
      </div>
      {pieces.length === 0 && (
        <div className={shell.empty}>
          <MoviesAndTv24Regular className={shell.emptyIcon} />
          <Caption1>{t('pieces.empty')}</Caption1>
        </div>
      )}
      <div className={styles.list}>
        {pieces.map((p) => (
          <button key={p.id} type="button" className={mergeClasses(styles.item, p.id === activeId && styles.itemActive)} onClick={() => onOpen(p.id)} title={p.error?.message ?? p.path} data-testid={`piece-item-${p.id}`}>
            <span className={styles.top}>
              <Text className={styles.name}>{localize(p.name, language) || p.id}</Text>
              {p.error ? (
                <Caption1 className={styles.bad}>
                  <Warning16Regular />
                  {t('pieces.broken')}
                </Caption1>
              ) : p.issues.length > 0 ? (
                <Caption1 className={styles.warn}>
                  <Warning16Regular />
                  {t('pieces.issues')}
                </Caption1>
              ) : null}
            </span>
            <Caption1 className={styles.mono}>
              {p.id}
              {p.format ? ` · ${formatText(p.format)}` : ''}
            </Caption1>
          </button>
        ))}
      </div>
    </div>
  );
}
