/**
 * Every annotation of the project in one list (docs/01-DESIGN.md section 18, workspace, step 2):
 * grouped by media, filtered by media, mark and tag, searched by text, address and tag. A click
 * opens the media's tab, goes to the annotation's frame, selects its range and makes its region on
 * the frame flash once.
 */
import { Caption1, Dropdown, Input, Menu, MenuItem, MenuList, MenuPopover, MenuTrigger, Option, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import {
  ArrowUpRight16Regular,
  ChevronDown16Regular,
  ChevronRight16Regular,
  Circle16Regular,
  Comment16Regular,
  Delete20Regular,
  Image16Regular,
  Link16Regular,
  NoteEdit20Regular,
  Pen16Regular,
  Search16Regular,
  Square16Regular,
  TextBulletListSquare16Regular,
} from '@fluentui/react-icons';
import { type ReactElement, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Annotation, MediaItem } from '../../../shared/api';
import { LINK_COLORS, MARK_COLORS } from '../annotations';
import { type MessageKey, useI18n } from '../i18n';
import { useShellStyles } from '../styles';

const KIND_ICONS: Record<string, ReactElement> = {
  range: <TextBulletListSquare16Regular />,
  region: <Square16Regular />,
  point: <Circle16Regular />,
  path: <ArrowUpRight16Regular />,
  stroke: <Pen16Regular />,
  comment: <Comment16Regular />,
  choice: <Image16Regular />,
  reference: <Link16Regular />,
};

const useStyles = makeStyles({
  filters: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, padding: `0 ${tokens.spacingHorizontalS} ${tokens.spacingVerticalS}` },
  filterRow: { display: 'flex', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  dropdown: { minWidth: 0, flexGrow: 1, flexBasis: 0, '& button': { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 } },
  list: { position: 'relative', flexGrow: 1, overflowY: 'auto', overflowX: 'hidden', minHeight: 0, padding: `0 ${tokens.spacingHorizontalXS} ${tokens.spacingVerticalS}` },
  group: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    width: '100%',
    boxSizing: 'border-box',
    height: '26px',
    padding: `0 ${tokens.spacingHorizontalXS}`,
    border: 'none',
    background: 'transparent',
    color: tokens.colorNeutralForeground2,
    fontWeight: tokens.fontWeightSemibold,
    fontSize: tokens.fontSizeBase200,
    cursor: 'pointer',
    textAlign: 'left',
    ':hover': { color: tokens.colorNeutralForeground1 },
  },
  groupName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexGrow: 1, minWidth: 0 },
  count: { color: tokens.colorNeutralForeground3, fontWeight: tokens.fontWeightRegular },
  item: {
    display: 'grid',
    gridTemplateColumns: '16px minmax(0, 1fr)',
    boxSizing: 'border-box',
    columnGap: tokens.spacingHorizontalS,
    width: '100%',
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS} ${tokens.spacingVerticalXS} 20px`,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    background: 'transparent',
    color: tokens.colorNeutralForeground1,
    textAlign: 'left',
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover },
    ':focus-visible': { outline: `2px solid ${tokens.colorStrokeFocus2}`, outlineOffset: '-2px' },
  },
  selected: { backgroundColor: tokens.colorSubtleBackgroundSelected, ':hover': { backgroundColor: tokens.colorSubtleBackgroundSelected } },
  icon: { display: 'flex', paddingTop: '2px' },
  line1: { display: 'flex', alignItems: 'baseline', gap: tokens.spacingHorizontalS, minWidth: 0 },
  at: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, color: tokens.colorNeutralForeground2, flexShrink: 0 },
  text: { fontSize: tokens.fontSizeBase200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  empty: { color: tokens.colorNeutralForeground3 },
  tags: { display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '2px' },
  tag: {
    padding: '0 6px',
    borderRadius: tokens.borderRadiusCircular,
    backgroundColor: tokens.colorNeutralBackground5,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase100,
    lineHeight: '16px',
    border: 'none',
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground2 },
  },
  index: { display: 'flex', flexWrap: 'wrap', gap: '4px' },
  tagCount: { marginLeft: '3px', opacity: 0.7 },
  lines: { position: 'absolute', left: 0, top: 0, width: '22px', pointerEvents: 'none', overflow: 'visible' },
  tagOn: { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground2 },
});

export interface AnnotationsViewProps {
  annotations: Annotation[];
  media: MediaItem[];
  selectedId: string | null;
  onOpen: (a: Annotation) => void;
  /** Take a tag off every annotation (offered on right click of a tag). */
  onRemoveTag: (tag: string) => void;
}

type MarkFilter = 'all' | 'keep' | 'change' | 'none';

export function AnnotationsView({ annotations, media, selectedId, onOpen, onRemoveTag }: AnnotationsViewProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [mediaFilter, setMediaFilter] = useState<string>('all');
  const [mark, setMark] = useState<MarkFilter>('all');
  const [tag, setTag] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [hover, setHover] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState<Record<string, number>>({});
  const [height, setHeight] = useState(0);

  const nameOf = (id: string) => {
    const m = media.find((x) => x.ref.id === id);
    return m ? (m.ref.label ?? m.absPath.split(/[\\/]/).pop() ?? id) : id;
  };

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = annotations.filter((a) => {
      if (mediaFilter !== 'all' && a.media !== mediaFilter) return false;
      if (mark !== 'all' && (a.mark ?? 'none') !== mark) return false;
      if (tag && !a.tags.includes(tag)) return false;
      if (!q) return true;
      return [a.text ?? '', a.at, a.id, ...a.tags].some((s) => s.toLowerCase().includes(q));
    });
    const byMedia = new Map<string, Annotation[]>();
    for (const a of shown) byMedia.set(a.media, [...(byMedia.get(a.media) ?? []), a]);
    // Media in the project's order; within one, by address then id.
    const order = media.map((m) => m.ref.id);
    return [...byMedia.entries()]
      .sort(([x], [y]) => (order.indexOf(x) === -1 ? 1e9 : order.indexOf(x)) - (order.indexOf(y) === -1 ? 1e9 : order.indexOf(y)))
      .map(([id, list]) => ({ id, list: list.sort((p, q2) => p.at.localeCompare(q2.at, undefined, { numeric: true }) || p.id.localeCompare(q2.id)) }));
  }, [annotations, media, query, mediaFilter, mark, tag]);
  const total = groups.reduce((n, g) => n + g.list.length, 0);

  // Every tag of the project with how many annotations carry it: the tag index.
  const tagIndex = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of annotations) for (const x of a.tags) counts.set(x, (counts.get(x) ?? 0) + 1);
    return [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  }, [annotations]);

  // Where each listed row sits (its middle, in the list's content), for the link lines.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      const next: Record<string, number> = {};
      list.querySelectorAll<HTMLElement>('[data-testid="annview-item"]').forEach((el) => {
        next[el.dataset.id ?? ''] = el.offsetTop + Math.min(el.offsetHeight / 2, 13);
      });
      setRows(next);
      setHeight(list.scrollHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    return () => ro.disconnect();
  }, [groups, collapsed]);

  /** Links whose both ends are listed: one curve each in the left gutter, nested by length. */
  const lines = useMemo(() => {
    const out: Array<{ key: string; from: string; to: string; rel: keyof typeof LINK_COLORS; y1: number; y2: number }> = [];
    for (const g of groups)
      for (const a of g.list)
        for (const l of a.links ?? []) {
          const y1 = rows[a.id];
          const y2 = rows[l.to.id];
          if (y1 !== undefined && y2 !== undefined) out.push({ key: `${a.id}-${l.to.id}-${l.rel}`, from: a.id, to: l.to.id, rel: l.rel, y1, y2 });
        }
    return out.sort((x, y) => Math.abs(x.y2 - x.y1) - Math.abs(y.y2 - y.y1));
  }, [groups, rows]);

  const toggle = (id: string) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const markLabel = (m: MarkFilter) => (m === 'all' ? t('annview.allMarks') : t(`ann.mark.${m}` as MessageKey));

  return (
    <>
      <div className={shell.panelHeader}>
        <span className={shell.panelTitle}>
          {t('nav.annotations')}
          <span className={shell.count}>{total === annotations.length ? total : `${total} / ${annotations.length}`}</span>
        </span>
      </div>
      <div className={styles.filters}>
        <Input size="small" contentBefore={<Search16Regular />} placeholder={t('annview.search')} value={query} onChange={(_e, d) => setQuery(d.value)} data-testid="annview-search" />
        <div className={styles.filterRow}>
          <Dropdown
            size="small"
            className={styles.dropdown}
            value={mediaFilter === 'all' ? t('annview.allMedia') : `${mediaFilter} ${nameOf(mediaFilter)}`}
            selectedOptions={[mediaFilter]}
            onOptionSelect={(_e, d) => setMediaFilter(d.optionValue ?? 'all')}
            data-testid="annview-media"
          >
            <Option value="all">{t('annview.allMedia')}</Option>
            {media.map((m) => (
              <Option key={m.ref.id} value={m.ref.id} text={`${m.ref.id} ${nameOf(m.ref.id)}`}>
                {`${m.ref.id} ${nameOf(m.ref.id)}`}
              </Option>
            ))}
          </Dropdown>
          <Dropdown size="small" className={styles.dropdown} value={markLabel(mark)} selectedOptions={[mark]} onOptionSelect={(_e, d) => setMark((d.optionValue as MarkFilter) ?? 'all')} data-testid="annview-mark">
            {(['all', 'keep', 'change', 'none'] as MarkFilter[]).map((m) => (
              <Option key={m} value={m} text={markLabel(m)}>
                {markLabel(m)}
              </Option>
            ))}
          </Dropdown>
        </div>
        {!tag && tagIndex.length > 0 && (
          <div className={styles.index} data-testid="annview-tag-index">
            {tagIndex.map(([x, n]) => (
              <Menu key={x} openOnContext>
                <MenuTrigger disableButtonEnhancement>
                  <button type="button" className={styles.tag} onClick={() => setTag(x)} data-testid="annview-index-tag" data-tag={x}>
                    #{x}
                    <span className={styles.tagCount}>{n}</span>
                  </button>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    <MenuItem icon={<Delete20Regular />} onClick={() => onRemoveTag(x)} data-testid="annview-tag-remove">
                      {t('tag.removeAll')}
                    </MenuItem>
                  </MenuList>
                </MenuPopover>
              </Menu>
            ))}
          </div>
        )}
        {tag && (
          <div className={styles.tags}>
            <button type="button" className={mergeClasses(styles.tag, styles.tagOn)} onClick={() => setTag(null)} title={t('annview.clearTag')} data-testid="annview-tag-filter">
              #{tag} ✕
            </button>
          </div>
        )}
      </div>
      <div className={styles.list} ref={listRef} data-testid="annview-list" data-lines={lines.length}>
        {lines.length > 0 && (
          <svg className={styles.lines} height={height} aria-hidden data-testid="annview-lines">
            <defs>
              {(Object.keys(LINK_COLORS) as Array<keyof typeof LINK_COLORS>).map((r) => (
                <marker key={r} id={`annview-arrow-${r}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" fill={LINK_COLORS[r]} />
                </marker>
              ))}
            </defs>
            {lines.map((l, i) => {
              // Longer links bend further out; the curve leaves and enters the rows' left edge.
              const bend = Math.max(2, 13 - (i % 4) * 3);
              const lit = hover === null || hover === l.from || hover === l.to;
              return (
                <path
                  key={l.key}
                  className={l.rel === 'see' ? undefined : 'aulve-draw'}
                  pathLength={1}
                  d={`M18,${l.y1} C${bend},${l.y1} ${bend},${l.y2} 17,${l.y2}`}
                  fill="none"
                  stroke={LINK_COLORS[l.rel]}
                  strokeWidth={lit && hover !== null ? 2.2 : 1.6}
                  strokeDasharray={l.rel === 'see' ? '0.04 0.03' : undefined}
                  opacity={lit ? 0.95 : 0.25}
                  markerEnd={`url(#annview-arrow-${l.rel})`}
                  data-testid="annview-line"
                  data-rel={l.rel}
                />
              );
            })}
          </svg>
        )}
        {annotations.length === 0 && (
          <div className={shell.empty}>
            <NoteEdit20Regular className={shell.emptyIcon} />
            <Caption1>{t('annview.empty')}</Caption1>
          </div>
        )}
        {annotations.length > 0 && total === 0 && <Caption1 style={{ display: 'block', padding: '8px 12px', color: tokens.colorNeutralForeground3 }}>{t('annview.noMatch')}</Caption1>}
        {groups.map((g) => {
          const open = !collapsed.has(g.id);
          return (
            <div key={g.id}>
              <button type="button" className={styles.group} onClick={() => toggle(g.id)} aria-expanded={open} data-testid="annview-group" data-media={g.id}>
                {open ? <ChevronDown16Regular /> : <ChevronRight16Regular />}
                <span className={styles.groupName}>
                  {g.id} · {nameOf(g.id)}
                </span>
                <span className={styles.count}>{g.list.length}</span>
              </button>
              {open &&
                g.list.map((a) => (
                  <div
                    key={a.id}
                    role="button"
                    tabIndex={0}
                    className={mergeClasses(styles.item, a.id === selectedId && styles.selected, 'aulve-appear')}
                    onClick={() => onOpen(a)}
                    onMouseEnter={() => setHover(a.id)}
                    onMouseLeave={() => setHover((h) => (h === a.id ? null : h))}
                    onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpen(a))}
                    title={a.text ?? ''}
                    data-testid="annview-item"
                    data-id={a.id}
                    data-media={a.media}
                  >
                    <span className={styles.icon} style={{ color: MARK_COLORS[a.mark ?? 'none'] }}>
                      {KIND_ICONS[a.kind] ?? <Comment16Regular />}
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <span className={styles.line1}>
                        <span className={styles.at}>{a.at}</span>
                        <span className={mergeClasses(styles.text, !a.text && styles.empty)}>{a.text || t(`ann.kind.${a.kind}` as MessageKey)}</span>
                      </span>
                      {a.tags.length > 0 && (
                        <span className={styles.tags}>
                          {a.tags.map((x) => (
                            <button
                              key={x}
                              type="button"
                              className={mergeClasses(styles.tag, tag === x && styles.tagOn)}
                              onClick={(e) => {
                                e.stopPropagation();
                                setTag(tag === x ? null : x);
                              }}
                              data-testid="annview-tag"
                            >
                              #{x}
                            </button>
                          ))}
                        </span>
                      )}
                    </span>
                  </div>
                ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
