/**
 * Briefs: the list in the side panel and the read view in the inspector.
 */
import { Badge, type BadgeProps, Button, Caption1, Menu, MenuItem, MenuList, MenuPopover, MenuTrigger, Subtitle2, Text, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Add16Regular, ArrowUndo16Regular, Bot20Regular, CheckmarkCircle16Regular, Copy16Regular, Delete16Regular, Delete20Regular, DocumentBulletList24Regular, Edit16Regular, Open16Regular, Warning16Regular } from '@fluentui/react-icons';
import type { BriefStatus } from '@aulve/core';
import type { ReactNode } from 'react';
import type { Annotation, Brief, BriefListing } from '../../../shared/api';
import { kindKey, markColor, shortId } from '../annotations';
import { type MessageKey, useI18n } from '../i18n';
import { useShellStyles } from '../styles';

const useStyles = makeStyles({
  panel: { display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1 },
  header: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}` },
  grow: { flexGrow: 1 },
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
  itemTop: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS },
  mono: { fontFamily: tokens.fontFamilyMonospace },
  muted: { color: tokens.colorNeutralForeground3 },
  title: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  viewTitle: { fontSize: tokens.fontSizeBase400, fontWeight: tokens.fontWeightSemibold, lineHeight: tokens.lineHeightBase400, overflowWrap: 'anywhere' },
  groupTitle: {
    marginTop: tokens.spacingVerticalS,
    paddingTop: tokens.spacingVerticalM,
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    fontWeight: tokens.fontWeightSemibold,
    fontSize: tokens.fontSizeBase300,
  },
  empty: { padding: `0 ${tokens.spacingHorizontalM}`, color: tokens.colorNeutralForeground3 },
  warn: { display: 'flex', gap: tokens.spacingHorizontalXS, padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalM}`, color: tokens.colorPaletteYellowForeground1, wordBreak: 'break-all' },
  actions: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS },
  chips: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS },
  intent: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
  annRow: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalS,
    border: 'none',
    background: 'none',
    padding: `${tokens.spacingVerticalXXS} 0`,
    color: tokens.colorNeutralForeground1,
    textAlign: 'left',
    cursor: 'pointer',
    fontSize: tokens.fontSizeBase200,
  },
  dot: { width: '10px', height: '10px', borderRadius: '50%', flexShrink: 0 },
  snippet: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: tokens.colorNeutralForeground2, minWidth: 0 },
});

const STATUS_COLOR: Record<BriefStatus, BadgeProps['color']> = { draft: 'informative', sent: 'brand', interpreted: 'warning', confirmed: 'success', done: 'subtle' };

export function StatusBadge({ status }: { status: BriefStatus }) {
  const { t } = useI18n();
  return (
    <Badge size="small" appearance="tint" color={STATUS_COLOR[status]} data-testid="brief-status" data-status={status}>
      {t(`brief.status.${status}` as MessageKey)}
    </Badge>
  );
}

export function BriefsPanel({
  listing,
  activeId,
  canCompose,
  onSelect,
  onNew,
  onDelete,
}: {
  listing: BriefListing;
  activeId: string | null;
  canCompose: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  /** Delete a brief (asks first); offered on right click. */
  onDelete: (id: string) => void;
}) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  return (
    <div className={styles.panel} data-testid="briefs-panel">
      <div className={shell.panelHeader}>
        <span className={shell.panelTitle}>
          {t('nav.briefs')}
          {listing.briefs.length > 0 && <span className={shell.count}>{listing.briefs.length}</span>}
        </span>
        <Tooltip content={canCompose ? t('cmd.sendToAgentTip') : t('brief.needMedia')} relationship="description">
          <Button size="small" icon={<Add16Regular />} disabledFocusable={!canCompose} onClick={() => canCompose && onNew()}>
            {t('brief.new')}
          </Button>
        </Tooltip>
      </div>
      {listing.problems.map((p) => (
        <Caption1 key={p.file} className={styles.warn}>
          <Warning16Regular />
          {p.message}
        </Caption1>
      ))}
      {listing.briefs.length === 0 && (
        <div className={shell.empty}>
          <DocumentBulletList24Regular className={shell.emptyIcon} />
          <Caption1>{t('brief.empty')}</Caption1>
        </div>
      )}
      <div className={styles.list}>
        {[...listing.briefs].reverse().map((b) => (
          <Menu key={b.id} openOnContext>
            <MenuTrigger disableButtonEnhancement>
          <button type="button" className={mergeClasses(styles.item, b.id === activeId && styles.itemActive)} onClick={() => onSelect(b.id)} data-testid={`brief-item-${b.id}`}>
            <span className={styles.itemTop}>
              <Caption1 className={styles.mono}>{b.id}</Caption1>
              <StatusBadge status={b.status} />
              <Caption1 className={styles.muted}>{t(`brief.goal.${b.goal}` as MessageKey)}</Caption1>
            </span>
            <Text className={styles.title}>{b.title}</Text>
          </button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem icon={<Delete20Regular />} onClick={() => onDelete(b.id)} data-testid={`brief-delete-menu-${b.id}`}>
                  {t('del.menu.brief')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        ))}
      </div>
    </div>
  );
}

export function BriefView({
  brief,
  annotations,
  onEdit,
  onSend,
  onMarkDone,
  onReopen,
  onOpenAnnotation,
  onOpenTab,
  onDelete,
  children,
}: {
  brief: Brief;
  /** Annotations of the whole project, to show the referenced ones. */
  annotations: Annotation[];
  onEdit: () => void;
  onSend: () => void;
  onMarkDone: () => void;
  /** Take a brief marked done back to the agent (back to draft if it was never sent). */
  onReopen: () => void;
  onOpenAnnotation: (a: Annotation) => void;
  /** Open the brief in a tab of the main area (absent when it is shown there). */
  onOpenTab?: () => void;
  /** Delete the brief (asks first). */
  onDelete?: () => void;
  /** The agent's interpretation, shown under the actions. */
  children?: ReactNode;
}) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const byId = new Map(annotations.map((a) => [a.id, a]));
  const annList = (ids: string[], testid: string) => (
    <div data-testid={testid}>
      {ids.map((id) => {
        const a = byId.get(id);
        return a ? (
          <button key={id} type="button" className={styles.annRow} onClick={() => onOpenAnnotation(a)}>
            <span className={styles.dot} style={{ backgroundColor: markColor(a) }} />
            <span className={styles.mono}>
              #{shortId(a.id)} {t(kindKey(a.kind))} · {a.media}@{a.at}
            </span>
            <span className={styles.snippet}>{a.text ?? ''}</span>
          </button>
        ) : (
          <Caption1 key={id} className={styles.muted}>
            {id} {t('brief.missingAnnotation')}
          </Caption1>
        );
      })}
    </div>
  );
  return (
    <section className={shell.section} data-testid="brief-view" data-id={brief.id}>
      <div className={styles.itemTop}>
        <Subtitle2 className={styles.mono}>{brief.id}</Subtitle2>
        <StatusBadge status={brief.status} />
        {brief.skip_confirmation && (
          <Badge appearance="outline" color="informative" size="small" data-testid="brief-skip-badge">
            {t('brief.skipConfirmationBadge')}
          </Badge>
        )}
        <span className={styles.grow} />
        {onOpenTab && (
          <Tooltip content={t('brief.openTab')} relationship="label">
            <Button size="small" appearance="subtle" icon={<Open16Regular />} onClick={onOpenTab} data-testid="brief-open-tab" />
          </Tooltip>
        )}
        <Tooltip content={t('brief.edit')} relationship="label">
          <Button size="small" appearance="subtle" icon={<Edit16Regular />} onClick={onEdit} data-testid="brief-edit" />
        </Tooltip>
        {onDelete && (
          <Tooltip content={t('del.menu.brief')} relationship="label">
            <Button size="small" appearance="subtle" icon={<Delete16Regular />} onClick={onDelete} data-testid="brief-delete" />
          </Tooltip>
        )}
      </div>
      <Text className={styles.viewTitle}>{brief.title}</Text>
      <div className={styles.actions}>
        <Button size="small" appearance={brief.status === 'draft' ? 'primary' : 'secondary'} icon={brief.status === 'draft' ? <Bot20Regular /> : <Copy16Regular />} onClick={onSend} data-testid="brief-view-send">
          {brief.status === 'draft' ? t('brief.send') : t('brief.copyAgain')}
        </Button>
        {brief.status === 'done' ? (
          <Button size="small" appearance="subtle" icon={<ArrowUndo16Regular />} onClick={onReopen} data-testid="brief-reopen">
            {t('brief.reopen')}
          </Button>
        ) : (
          <Button size="small" appearance="subtle" icon={<CheckmarkCircle16Regular />} onClick={onMarkDone} data-testid="brief-done">
            {t('brief.markDone')}
          </Button>
        )}
      </div>
      {children}
      <span className={styles.groupTitle}>{t('brief.contents')}</span>
      <div className={shell.fields}>
        <span className={shell.fieldLabel}>{t('brief.field.goal')}</span>
        <span>{t(`brief.goal.${brief.goal}` as MessageKey)}</span>
        <span className={shell.fieldLabel}>{t('brief.field.source')}</span>
        <span className={styles.mono}>
          {brief.sources.map((s) => (
            <span key={`${s.media}@${s.range}`} style={{ display: 'block' }}>
              {s.media}@{s.range}
              {s.time ? ` (${s.time[0].toFixed(3)}–${s.time[1].toFixed(3)} s)` : ''}
            </span>
          ))}
        </span>
        {brief.focus.length > 0 && (
          <>
            <span className={shell.fieldLabel}>{t('brief.field.focus')}</span>
            <span className={styles.chips}>
              {brief.focus.map((tag) => (
                <Badge key={tag} appearance="tint" color="brand">
                  {t(`ann.tag.${tag}` as MessageKey) || tag}
                </Badge>
              ))}
            </span>
          </>
        )}
        {brief.avoid.length > 0 && (
          <>
            <span className={shell.fieldLabel}>{t('brief.field.avoid')}</span>
            <span className={styles.chips}>
              {brief.avoid.map((tag) => (
                <Badge key={tag} appearance="tint" color="warning">
                  {t(`ann.tag.${tag}` as MessageKey) || tag}
                </Badge>
              ))}
            </span>
          </>
        )}
      </div>
      {brief.intent && (
        <>
          <Caption1 className={shell.fieldLabel}>{t('brief.field.intent')}</Caption1>
          <Text className={styles.intent}>{brief.intent}</Text>
        </>
      )}
      {brief.annotations.length > 0 && (
        <>
          <Caption1 className={shell.fieldLabel}>{t('brief.field.annotations')}</Caption1>
          {annList(brief.annotations, 'brief-view-annotations')}
        </>
      )}
      {brief.keep.length > 0 && (
        <>
          <Caption1 className={shell.fieldLabel}>{t('brief.field.keep')}</Caption1>
          {annList(brief.keep, 'brief-view-keep')}
        </>
      )}
      {brief.analysis.length > 0 && (
        <>
          <Caption1 className={shell.fieldLabel} title={t('brief.analysisSentHint')}>
            {t('brief.field.analysis')}
          </Caption1>
          <ul style={{ margin: 0, paddingLeft: '1.2em' }} data-testid="brief-view-analysis">
            {brief.analysis.map((ref) => (
              <li key={ref.file} title={ref.file}>
                <Text weight="semibold">{t(`tasks.kind.${ref.kind}` as MessageKey)}</Text>
                <Text> · {ref.summary}</Text>
              </li>
            ))}
          </ul>
        </>
      )}
      {brief.acceptance.length > 0 && (
        <>
          <Caption1 className={shell.fieldLabel}>{t('brief.field.acceptanceShort')}</Caption1>
          <ul style={{ margin: 0, paddingLeft: '1.2em' }}>
            {brief.acceptance.map((line) => (
              <li key={line}>
                <Text>{line}</Text>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
