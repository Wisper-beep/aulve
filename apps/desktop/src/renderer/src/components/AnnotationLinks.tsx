/**
 * Links of the selected annotation (docs/01-DESIGN.md section 18, workspace step 3): the links it
 * makes (same place / make it like / see also), with their targets, and the links that point at it.
 * A click on either goes to the other annotation, also in another media. "Link…" picks a target
 * from all annotations of the project.
 */
import { Button, Caption1, Input, Popover, PopoverSurface, PopoverTrigger, ToggleButton, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowLeft16Regular, ArrowRight16Regular, Dismiss12Regular, Link16Regular, Search16Regular } from '@fluentui/react-icons';
import { type Annotation, type AnnotationLink, LINK_RELS, type LinkRel, backLinks, resolveLinks } from '@aulve/core';
import { useMemo, useState } from 'react';
import { LINK_COLORS } from '../annotations';
import { type MessageKey, useI18n } from '../i18n';

const useStyles = makeStyles({
  head: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
  label: { color: tokens.colorNeutralForeground3, flexGrow: 1 },
  list: { display: 'flex', flexDirection: 'column', gap: '2px' },
  row: {
    display: 'grid',
    gridTemplateColumns: 'auto auto minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: tokens.spacingHorizontalS,
    padding: `2px ${tokens.spacingHorizontalXS}`,
    borderRadius: tokens.borderRadiusMedium,
    cursor: 'pointer',
    fontSize: tokens.fontSizeBase200,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover },
  },
  missing: { opacity: 0.55, cursor: 'default', textDecorationLine: 'line-through' },
  rel: { padding: '0 6px', borderRadius: tokens.borderRadiusCircular, fontSize: tokens.fontSizeBase100, lineHeight: '16px', whiteSpace: 'nowrap', color: '#111' },
  addr: { fontFamily: tokens.fontFamilyMonospace, whiteSpace: 'nowrap' },
  text: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: tokens.colorNeutralForeground2 },
  none: { color: tokens.colorNeutralForeground3, lineHeight: tokens.lineHeightBase200 },
  form: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, width: '320px' },
  rels: { display: 'flex', gap: tokens.spacingHorizontalXS },
  picker: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '180px',
    overflowY: 'auto',
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  pick: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: tokens.spacingHorizontalS,
    padding: `3px ${tokens.spacingHorizontalS}`,
    border: 'none',
    background: 'none',
    color: tokens.colorNeutralForeground1,
    textAlign: 'left',
    cursor: 'pointer',
    fontSize: tokens.fontSizeBase200,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover },
  },
  picked: { backgroundColor: tokens.colorSubtleBackgroundSelected, boxShadow: `inset 3px 0 0 ${tokens.colorBrandBackground}` },
  relDot: { width: '8px', height: '8px', borderRadius: '50%' },
});

export interface AnnotationLinksProps {
  a: Annotation;
  all: readonly Annotation[];
  onChange: (links: AnnotationLink[]) => void;
  onOpen: (target: { media: string; id: string }) => void;
}

export function AnnotationLinks({ a, all, onChange, onOpen }: AnnotationLinksProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const links = useMemo(() => resolveLinks(a, all), [a, all]);
  const back = useMemo(() => backLinks(a, all), [a, all]);
  const [open, setOpen] = useState(false);

  const relChip = (rel: LinkRel) => (
    <span className={styles.rel} style={{ backgroundColor: LINK_COLORS[rel] }}>
      {t(`link.rel.${rel}` as MessageKey)}
    </span>
  );

  return (
    <div data-testid="ann-links">
      <div className={styles.head}>
        <Caption1 className={styles.label}>{t('link.title')}</Caption1>
        <Popover open={open} onOpenChange={(_e, d) => setOpen(d.open)} positioning="below-end" trapFocus>
          <PopoverTrigger disableButtonEnhancement>
            <Button size="small" appearance="subtle" icon={<Link16Regular />} data-testid="link-add">
              {t('link.add')}
            </Button>
          </PopoverTrigger>
          <PopoverSurface>
            <LinkForm
              self={a}
              all={all}
              onAdd={(link) => {
                setOpen(false);
                onChange([...(a.links ?? []).filter((l) => !(l.to.id === link.to.id && l.rel === link.rel)), link]);
              }}
            />
          </PopoverSurface>
        </Popover>
      </div>
      {links.length === 0 && back.length === 0 && <Caption1 className={styles.none}>{t('link.none')}</Caption1>}
      <div className={styles.list}>
        {links.map((l, i) => (
          <div
            key={`${l.to.id}-${l.rel}`}
            role="button"
            tabIndex={l.missing ? -1 : 0}
            className={mergeClasses(styles.row, l.missing && styles.missing)}
            onClick={() => !l.missing && onOpen(l.to)}
            onKeyDown={(e) => e.key === 'Enter' && !l.missing && onOpen(l.to)}
            title={l.note ?? ''}
            data-testid="link-row"
            data-to={l.to.id}
            data-rel={l.rel}
          >
            <ArrowRight16Regular style={{ color: LINK_COLORS[l.rel] }} />
            {relChip(l.rel)}
            <span className={styles.text}>
              <span className={styles.addr}>
                {l.to.media}@{l.target?.at ?? l.to.id}
              </span>{' '}
              {l.missing ? t('link.missing') : (l.note ?? l.target?.text ?? '')}
            </span>
            <Tooltip content={t('link.remove')} relationship="label">
              <Button
                size="small"
                appearance="subtle"
                icon={<Dismiss12Regular />}
                onClick={(e) => {
                  e.stopPropagation();
                  onChange((a.links ?? []).filter((_x, j) => j !== i));
                }}
                data-testid="link-remove"
              />
            </Tooltip>
          </div>
        ))}
        {back.map((b) => (
          <div
            key={`${b.from.id}-${b.rel}`}
            role="button"
            tabIndex={0}
            className={styles.row}
            onClick={() => onOpen(b.from)}
            onKeyDown={(e) => e.key === 'Enter' && onOpen(b.from)}
            title={`${t('link.from')}: ${b.note ?? ''}`}
            data-testid="backlink-row"
            data-from={b.from.id}
          >
            <ArrowLeft16Regular style={{ color: LINK_COLORS[b.rel] }} />
            {relChip(b.rel)}
            <span className={styles.text}>
              <span className={styles.addr}>
                {b.from.media}@{b.from.at}
              </span>{' '}
              {b.note ?? b.from.text ?? ''}
            </span>
            <span />
          </div>
        ))}
      </div>
    </div>
  );
}

function LinkForm({ self, all, onAdd }: { self: Annotation; all: readonly Annotation[]; onAdd: (link: AnnotationLink) => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [rel, setRel] = useState<LinkRel>('like');
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<Annotation | null>(null);
  const [note, setNote] = useState('');
  const label = (x: Annotation) => `${x.media}@${x.at}  ${x.text ?? x.id}`;
  const options = useMemo(() => {
    const q = query.trim().toLowerCase();
    // Other media first: links across videos are the common case.
    return all
      .filter((x) => x.id !== self.id)
      .filter((x) => !q || label(x).toLowerCase().includes(q) || x.id.includes(q) || x.tags.some((tag) => tag.includes(q.replace(/^#/, ''))))
      .sort((x, y) => Number(x.media === self.media) - Number(y.media === self.media) || x.media.localeCompare(y.media, undefined, { numeric: true }) || x.at.localeCompare(y.at, undefined, { numeric: true }))
      .slice(0, 50);
  }, [all, self, query]);

  return (
    <div className={styles.form} data-testid="link-form">
      <div className={styles.rels} role="radiogroup">
        {LINK_RELS.map((r) => (
          <Tooltip key={r} content={t(`link.relHint.${r}` as MessageKey)} relationship="description">
            <ToggleButton size="small" checked={rel === r} appearance={rel === r ? 'primary' : 'secondary'} onClick={() => setRel(r)} icon={<span className={styles.relDot} style={{ backgroundColor: LINK_COLORS[r] }} />} data-testid={`link-rel-${r}`}>
              {t(`link.rel.${r}` as MessageKey)}
            </ToggleButton>
          </Tooltip>
        ))}
      </div>
      <Caption1>{t('link.target')}</Caption1>
      <Input size="small" contentBefore={<Search16Regular />} placeholder={t('link.targetPlaceholder')} value={query} onChange={(_e, d) => setQuery(d.value)} data-testid="link-target" />
      <div className={styles.picker} role="listbox" aria-label={t('link.target')}>
        {options.map((x) => (
          <button
            key={x.id}
            type="button"
            role="option"
            aria-selected={target?.id === x.id}
            className={mergeClasses(styles.pick, target?.id === x.id && styles.picked)}
            onClick={() => setTarget(x)}
            data-testid="link-option"
            data-id={x.id}
          >
            <span className={styles.addr}>
              {x.media}@{x.at}
            </span>
            <span className={styles.text}>{x.text ?? x.id}</span>
          </button>
        ))}
      </div>
      <Input size="small" placeholder={t('link.note')} value={note} onChange={(_e, d) => setNote(d.value)} data-testid="link-note" />
      <Button
        appearance="primary"
        size="small"
        disabled={!target}
        onClick={() => target && onAdd({ to: { media: target.media, id: target.id }, rel, ...(note.trim() && { note: note.trim() }) })}
        data-testid="link-confirm"
      >
        {t('link.confirm')}
      </Button>
    </div>
  );
}
