/**
 * Inspector section for annotations: the list for the active media and an
 * editor for the selected one (note, focus tags, keep/change, time).
 */
import { Badge, Button, Caption1, Subtitle2, Textarea, ToggleButton, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowSync16Regular, ArrowTrendingLines20Regular, CommentAdd16Regular, Delete16Regular, TextBulletListSquareEdit20Regular, Warning16Regular } from '@fluentui/react-icons';
import { type AnnotationMark, type AnnotationPatch, FOCUS_TAGS } from '@aulve/core';
import { useEffect, useRef, useState } from 'react';
import { MARK_COLORS, type ResolvedAnnotation, kindKey, markColor, shortId } from '../annotations';
import { type MessageKey, useI18n } from '../i18n';
import { useShellStyles } from '../styles';

const useStyles = makeStyles({
  header: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
  grow: { flexGrow: 1 },
  list: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '220px',
    overflowY: 'auto',
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
  },
  row: {
    display: 'grid',
    gridTemplateColumns: '10px auto auto minmax(0, 1fr)',
    alignItems: 'center',
    columnGap: tokens.spacingHorizontalS,
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`,
    border: 'none',
    background: 'none',
    color: tokens.colorNeutralForeground1,
    textAlign: 'left',
    cursor: 'pointer',
    fontSize: tokens.fontSizeBase200,
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  rowSelected: {
    backgroundColor: tokens.colorNeutralBackground1Selected,
    boxShadow: `inset 3px 0 0 ${tokens.colorBrandBackground}`,
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Selected },
  },
  count: { color: tokens.colorNeutralForeground3, fontWeight: tokens.fontWeightRegular, marginLeft: tokens.spacingHorizontalXS },
  emptyHint: { color: tokens.colorNeutralForeground3, lineHeight: tokens.lineHeightBase300 },
  dot: { width: '10px', height: '10px', borderRadius: '50%' },
  mono: { fontFamily: tokens.fontFamilyMonospace, whiteSpace: 'nowrap' },
  snippet: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: tokens.colorNeutralForeground2 },
  detail: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, paddingTop: tokens.spacingVerticalS, minWidth: 0 },
  label: { color: tokens.colorNeutralForeground3 },
  chips: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS },
  warn: { display: 'flex', gap: tokens.spacingHorizontalXS, alignItems: 'center', color: tokens.colorPaletteYellowForeground1 },
});

export interface AnnotationPanelProps {
  mediaId: string;
  items: ResolvedAnnotation[];
  selectedId: string | null;
  /** Id of a just-created annotation whose note field takes focus (once). */
  noteFocus: string | null;
  onNoteFocused: () => void;
  hasSelection: boolean;
  onSelect: (item: ResolvedAnnotation) => void;
  onAddRange: () => void;
  onAddComment: () => void;
  onPatch: (id: string, patch: AnnotationPatch) => void;
  onRetime: (id: string) => void;
  onDelete: (id: string) => void;
  /** Track a region annotation (its box, from its frame) and fit easings; offered for regions. */
  onTrack?: (item: ResolvedAnnotation) => void;
}

export function AnnotationPanel({ mediaId, items, selectedId, noteFocus, onNoteFocused, hasSelection, onSelect, onAddRange, onAddComment, onPatch, onRetime, onDelete, onTrack }: AnnotationPanelProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const selected = items.find((i) => i.a.id === selectedId) ?? null;

  return (
    <section className={shell.section} data-testid="annotation-panel">
      <div className={styles.header}>
        <Subtitle2 className={styles.grow}>
          {t('ann.title')}
          <span className={styles.count}>{items.length}</span>
        </Subtitle2>
        <Tooltip content={hasSelection ? t('ann.addRangeTip') : t('ann.needSelection')} relationship="description">
          <Button size="small" appearance="subtle" icon={<TextBulletListSquareEdit20Regular />} disabledFocusable={!hasSelection} onClick={() => hasSelection && onAddRange()} data-testid="ann-add-range">
            {t('ann.addRange')}
          </Button>
        </Tooltip>
        <Tooltip content={t('ann.addCommentTip')} relationship="description">
          <Button size="small" appearance="subtle" icon={<CommentAdd16Regular />} onClick={onAddComment} data-testid="ann-add-comment">
            {t('ann.addComment')}
          </Button>
        </Tooltip>
      </div>
      {items.length === 0 ? (
        <Caption1 className={styles.emptyHint}>{t('ann.empty')}</Caption1>
      ) : (
        <div className={styles.list} role="listbox" aria-label={t('ann.title')}>
          {items.map((item) => (
            <button
              key={item.a.id}
              type="button"
              role="option"
              aria-selected={item.a.id === selectedId}
              className={mergeClasses(styles.row, item.a.id === selectedId && styles.rowSelected)}
              onClick={() => onSelect(item)}
              data-testid={`ann-row-${item.a.id}`}
            >
              <span className={styles.dot} style={{ backgroundColor: markColor(item.a) }} />
              <span className={styles.mono}>#{shortId(item.a.id)}</span>
              <span className={styles.mono}>
                {t(kindKey(item.a.kind))} · {item.a.at}
              </span>
              <span className={styles.snippet}>{item.error ? `⚠ ${item.error}` : (item.a.text ?? '')}</span>
            </button>
          ))}
        </div>
      )}
      {selected && <AnnotationEditor key={selected.a.id} mediaId={mediaId} item={selected} noteFocus={noteFocus} onNoteFocused={onNoteFocused} onPatch={onPatch} onRetime={onRetime} onDelete={onDelete} onTrack={onTrack} />}
    </section>
  );
}

function AnnotationEditor({
  mediaId,
  item,
  noteFocus,
  onNoteFocused,
  onPatch,
  onRetime,
  onDelete,
  onTrack,
}: {
  mediaId: string;
  item: ResolvedAnnotation;
  noteFocus: string | null;
  onNoteFocused: () => void;
  onPatch: (id: string, patch: AnnotationPatch) => void;
  onRetime: (id: string) => void;
  onDelete: (id: string) => void;
  onTrack?: (item: ResolvedAnnotation) => void;
}) {
  const styles = useStyles();
  const { t } = useI18n();
  const a = item.a;
  const [text, setText] = useState(a.text ?? '');
  const textRef = useRef<HTMLTextAreaElement>(null);
  const savedText = useRef(a.text ?? '');

  // Follow changes made elsewhere (another window, an agent) unless the field is being edited.
  useEffect(() => {
    if (document.activeElement !== textRef.current) setText(a.text ?? '');
    savedText.current = a.text ?? '';
  }, [a.text]);

  // Only a new annotation takes the focus; selecting one keeps the keyboard shortcuts working.
  useEffect(() => {
    if (noteFocus !== a.id) return;
    textRef.current?.focus();
    onNoteFocused();
  }, [noteFocus, a.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveText = () => {
    if (text !== savedText.current) {
      savedText.current = text;
      onPatch(a.id, { text });
    }
  };

  // Save while typing, after a short pause.
  useEffect(() => {
    if (text === savedText.current) return;
    const timer = setTimeout(saveText, 700);
    return () => clearTimeout(timer);
  });

  const toggleTag = (tag: string) => onPatch(a.id, { tags: a.tags.includes(tag) ? a.tags.filter((x) => x !== tag) : [...a.tags, tag] });
  const setMark = (mark: AnnotationMark | null) => onPatch(a.id, { mark });
  const custom = a.tags.filter((tag) => !(FOCUS_TAGS as readonly string[]).includes(tag));

  return (
    <div className={styles.detail} data-testid="ann-editor" data-id={a.id}>
      <div className={styles.header}>
        <span className={styles.dot} style={{ backgroundColor: markColor(a) }} />
        <Caption1 className={styles.mono}>
          {mediaId}@{a.at}
        </Caption1>
        <Caption1 className={styles.label}>
          {a.id} · {t(kindKey(a.kind))}
        </Caption1>
        {a.created_by === 'agent' && <Badge size="small" appearance="tint">{t('ann.byAgent')}</Badge>}
        <span className={styles.grow} />
        {onTrack && a.kind === 'region' && !item.error && (
          <Tooltip content={t('ann.track')} relationship="label">
            <Button size="small" appearance="subtle" icon={<ArrowTrendingLines20Regular />} onClick={() => onTrack(item)} data-testid="ann-track" />
          </Tooltip>
        )}
        <Tooltip content={t('ann.retime')} relationship="label">
          <Button size="small" appearance="subtle" icon={<ArrowSync16Regular />} onClick={() => onRetime(a.id)} data-testid="ann-retime" />
        </Tooltip>
        <Tooltip content={t('ann.delete')} relationship="label">
          <Button size="small" appearance="subtle" icon={<Delete16Regular />} onClick={() => onDelete(a.id)} data-testid="ann-delete" />
        </Tooltip>
      </div>
      {item.error && (
        <Caption1 className={styles.warn}>
          <Warning16Regular />
          {t('ann.unresolved', { at: a.at, message: item.error })}
        </Caption1>
      )}
      <Textarea
        ref={textRef}
        value={text}
        placeholder={t('ann.textPlaceholder')}
        resize="vertical"
        onChange={(_e, d) => setText(d.value)}
        onBlur={saveText}
        onKeyDown={(e) => {
          if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
            e.preventDefault();
            textRef.current?.blur();
          }
        }}
        textarea={{ 'data-testid': 'ann-text' } as Record<string, string>}
      />
      <Caption1 className={styles.label}>{t('ann.markLabel')}</Caption1>
      <div className={styles.chips}>
        {([null, 'keep', 'change'] as const).map((m) => (
          <ToggleButton
            key={m ?? 'none'}
            size="small"
            checked={(a.mark ?? null) === m}
            appearance={(a.mark ?? null) === m ? 'primary' : 'secondary'}
            onClick={() => setMark(m)}
            icon={<span className={styles.dot} style={{ backgroundColor: MARK_COLORS[m ?? 'none'] }} />}
            data-testid={`mark-${m ?? 'none'}`}
          >
            {t(`ann.mark.${m ?? 'none'}` as MessageKey)}
          </ToggleButton>
        ))}
      </div>
      <Caption1 className={styles.label}>{t('ann.tags')}</Caption1>
      <div className={styles.chips}>
        {FOCUS_TAGS.map((tag) => (
          <ToggleButton
            key={tag}
            size="small"
            shape="circular"
            checked={a.tags.includes(tag)}
            appearance={a.tags.includes(tag) ? 'primary' : 'secondary'}
            onClick={() => toggleTag(tag)}
            data-testid={`tag-${tag}`}
          >
            {t(`ann.tag.${tag}` as MessageKey)}
          </ToggleButton>
        ))}
        {custom.map((tag) => (
          <Badge key={tag} appearance="outline">
            {tag}
          </Badge>
        ))}
      </div>
    </div>
  );
}
