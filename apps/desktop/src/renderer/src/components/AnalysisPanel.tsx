/**
 * The analysis section of the right column (docs/01-DESIGN.md section 7): the results that exist for
 * the open media, a line of key numbers each, the detail on demand (sync events, track moves, compare
 * stretches, cuts; a click goes to the frame), the pictures, and whether each kind shows on the
 * timeline. Measurements only: people's annotations and the agent's interpretation have their own
 * places.
 */
import { Badge, Button, Caption1, Spinner, ToggleButton, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ChevronDown16Regular, ChevronRight16Regular, Eye16Regular, EyeOff16Regular, Image16Regular, TextBulletListSquare16Regular } from '@fluentui/react-icons';
import { useEffect, useState } from 'react';
import type { AnalysisResultInfo, SyncEvent } from '../../../shared/api';
import { type MessageKey, type Translate, useI18n } from '../i18n';
import { syncText } from './Timeline';

const api = window.aulve;

/** Kinds drawn on the timeline, each shown or hidden on its own. */
export type LaneKind = 'scan' | 'audio' | 'sync' | 'track';
const LANE_KINDS: readonly string[] = ['scan', 'audio', 'sync', 'track'];
const ORDER = ['scan', 'audio', 'sync', 'style', 'track', 'compare', 'frames'];
const MAX_ITEMS = 120;

const useStyles = makeStyles({
  list: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  row: { display: 'flex', flexDirection: 'column', gap: '2px', borderRadius: tokens.borderRadiusMedium, padding: `${tokens.spacingVerticalXXS} 0` },
  head: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  title: { fontWeight: tokens.fontWeightSemibold, whiteSpace: 'nowrap', flexShrink: 0 },
  line: { color: tokens.colorNeutralForeground2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flexGrow: 1 },
  wrap: { whiteSpace: 'normal' },
  tools: { display: 'flex', alignItems: 'center', flexShrink: 0 },
  detail: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '220px',
    overflowY: 'auto',
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
    marginLeft: tokens.spacingHorizontalL,
  },
  item: {
    display: 'flex',
    gap: tokens.spacingHorizontalS,
    alignItems: 'baseline',
    padding: `2px ${tokens.spacingHorizontalS}`,
    cursor: 'pointer',
    border: 'none',
    background: 'none',
    textAlign: 'left',
    color: tokens.colorNeutralForeground1,
    fontSize: tokens.fontSizeBase200,
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  mono: { fontFamily: tokens.fontFamilyMonospace, whiteSpace: 'nowrap' },
  off: { color: tokens.colorPaletteRedForeground1 },
  muted: { color: tokens.colorNeutralForeground3 },
  note: { color: tokens.colorNeutralForeground3, padding: `2px ${tokens.spacingHorizontalS}` },
  actions: { display: 'flex', gap: tokens.spacingHorizontalXS, flexWrap: 'wrap' },
  style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`, borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, fontSize: tokens.fontSizeBase200 },
  label: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase100 },
  strip: { display: 'flex', alignItems: 'flex-end', height: '28px', gap: '1px' },
  bar: { flexShrink: 0, minWidth: '2px', backgroundColor: tokens.colorBrandBackground, borderRadius: '1px 1px 0 0', cursor: 'pointer', border: 'none', padding: 0, ':hover': { backgroundColor: tokens.colorBrandBackgroundHover } },
  edgeBar: { opacity: 0.45 },
  buckets: { display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '2px', alignItems: 'end' },
  bucket: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1px', fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3 },
  bucketBar: { width: '100%', backgroundColor: tokens.colorNeutralForeground3, borderRadius: '1px' },
  link: { border: 'none', background: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', color: tokens.colorNeutralForeground1, fontSize: tokens.fontSizeBase200, ':hover': { textDecoration: 'underline' } },
});

const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** Key numbers of a result, in the window's language. */
export function analysisLine(info: AnalysisResultInfo, t: Translate): string {
  const s = info.summary;
  switch (info.kind) {
    case 'scan':
      return t('analysis.line.scan', { shots: String(num(s.shots)), cuts: String(num(s.cuts)), transitions: String(num(s.dissolves) + num(s.fades)), flashes: String(num(s.flashes)) });
    case 'audio':
      return typeof s.bpm === 'number'
        ? t('analysis.line.audio', { bpm: String(s.bpm), bars: String(num(s.bars)), onsets: String(num(s.onsets)), lufs: String(s.loudness ?? '—') })
        : t('analysis.line.audioUnknown', { onsets: String(num(s.onsets)), lufs: String(s.loudness ?? '—') });
    case 'sync': {
      const shift = typeof s.systematicOffsetMs === 'number' ? ` · ${t(s.systematicOffsetMs > 0 ? 'timeline.syncLateAll' : 'timeline.syncEarlyAll', { ms: String(Math.abs(Math.round(s.systematicOffsetMs))) })}` : '';
      return (num(s.flagged) ? t('analysis.line.syncOff', { n: String(num(s.flagged)), worst: String(s.worst ?? '?'), max: String(num(s.maxAbsOffsetFrames)) }) : t('analysis.line.syncOk', { n: String(num(s.measured)) })) + shift;
    }
    case 'frames':
      return t('analysis.line.frames', { view: t(`frames.view.${String(s.view ?? 'sheet')}` as MessageKey), range: String(s.range ?? ''), frames: String(num(s.frames)) });
    case 'compare':
      return t('analysis.line.compare', { other: info.other ?? '?', mean: num(s.ssimMean).toFixed(3), segments: String(num(s.segments)) });
    case 'style': {
      const beat = typeof s.cutsOnBeatShare === 'number' && typeof s.chanceShare === 'number' ? t('analysis.line.styleBeat', { share: String(Math.round(s.cutsOnBeatShare * 100)), chance: String(Math.round(s.chanceShare * 100)) }) : '';
      return t('analysis.line.style', { shots: String(num(s.shots)), avg: String(s.averageShotS ?? '—'), median: String(s.medianShotS ?? '—'), perMin: String(s.cutsPerMinute ?? '—') }) + beat;
    }
    case 'track':
      return t('analysis.line.track', { range: String(s.range ?? ''), tracked: String(num(s.tracked)), frames: String(num(s.frames)), fitted: String(num(s.fitted)), moves: String(num(s.moves)) });
    default:
      return info.line;
  }
}

/** A clickable line of a result's detail. */
interface Item {
  key: string;
  frame: number;
  at: string;
  text: string;
  flagged?: boolean;
}

/** The detail lines of a result file (the parts a person scans: events, moves, stretches, cuts). */
function itemsOf(kind: string, data: Record<string, unknown>, t: Translate): Item[] {
  const list = (v: unknown) => (Array.isArray(v) ? (v as Array<Record<string, unknown>>) : []);
  if (kind === 'sync') {
    return list(data.events).map((ev) => ({ key: String(ev.index), frame: num(ev.frame), at: String(ev.at ?? ''), text: `@${String(ev.name)} · ${syncText(ev as unknown as SyncEvent, t)}`, flagged: ev.flagged === true }));
  }
  if (kind === 'track') {
    const props = ((data.fitted as Record<string, unknown> | undefined)?.properties ?? {}) as Record<string, unknown>;
    const out: Item[] = [];
    for (const [prop, moves] of Object.entries(props)) {
      for (const mv of list(moves)) {
        const sug = list(mv.candidates).find((c) => c.type === mv.suggested);
        const fit =
          mv.status === 'fitted' && sug
            ? t('analysis.trackFit', { curve: String(mv.suggested), quality: t(`analysis.quality.${String(mv.quality)}` as MessageKey), rms: num(sug.rms).toFixed(2) })
            : t(`timeline.trackStatus.${String(mv.status)}` as MessageKey);
        out.push({ key: `${prop}:${num(mv.start)}`, frame: num(mv.start), at: String(mv.at ?? ''), text: `${t('timeline.trackMove', { property: prop })} · ${fit}` });
      }
    }
    return out.sort((a, b) => a.frame - b.frame);
  }
  if (kind === 'compare') {
    return list(data.segments).map((sg, i) => ({ key: String(i), frame: num(sg.start), at: String(sg.at ?? ''), text: t('analysis.compareSegment', { ssim: num(sg.ssimMin).toFixed(3) }), flagged: true }));
  }
  if (kind === 'style') {
    return list(data.shots).map((x) => {
      const parts = [`@${String(x.name)}`, t('analysis.style.shot', { len: num(x.lengthS).toFixed(2) })];
      if (typeof x.beats === 'number') parts.push(t('analysis.style.beats', { beats: String(x.beats) }));
      parts.push(t(`analysis.style.in.${String(x.in)}` as MessageKey));
      if (x.edge) parts.push(t('analysis.style.edge'));
      return { key: String(x.name), frame: num(x.start), at: String(x.at ?? ''), text: parts.join(' · ') };
    });
  }
  if (kind === 'scan') {
    const cuts = list(data.cuts).map((c, i) => ({ key: `cut${i + 1}`, frame: num(c.frame), at: String(c.at ?? ''), text: `@cut${i + 1}` }));
    let d = 0;
    let f = 0;
    const trans = list(data.transitions).map((tr) => {
      const name = tr.kind === 'dissolve' ? `dissolve${++d}` : `fade${++f}`;
      return { key: name, frame: num(tr.start), at: String(tr.at ?? ''), text: `@${name}` };
    });
    return [...cuts, ...trans].sort((a, b) => a.frame - b.frame);
  }
  return [];
}

type Data = Record<string, unknown>;

/** The edit style at a glance: shot lengths over time, their spread, pace, transitions, music. */
function StyleSummary({ data, media, onSeek }: { data: Data; media: string; onSeek: (media: string, frame: number) => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const list = (v: unknown) => (Array.isArray(v) ? (v as Data[]) : []);
  const s = (data.summary ?? {}) as Data;
  const shots = list(data.shots);
  const dist = (data.distribution ?? null) as Data | null;
  const pace = (data.pace ?? {}) as Data;
  const tr = (data.transitions ?? {}) as Data;
  const music = (data.music ?? {}) as Data;
  const total = shots.reduce((a, x) => a + num(x.lengthS), 0) || 1;
  const cap = Math.max(...shots.map((x) => num(x.lengthS)), 0.001);
  const buckets = list(dist?.buckets);
  const most = Math.max(...buckets.map((b) => num(b.shots)), 1);
  const pct = (v: unknown) => String(Math.round(num(v) * 100));
  const run = (key: 'fastest' | 'slowest') => {
    const r = pace[key] as Data | null | undefined;
    const ids = Array.isArray(r?.shots) ? (r!.shots as number[]) : null;
    if (!r || !ids) return null;
    const first = shots.find((x) => x.index === ids[0]);
    return (
      <button type="button" className={styles.link} onClick={() => first && onSeek(media, num(first.start))} data-testid={`style-${key}`}>
        {t(key === 'fastest' ? 'analysis.style.fastest' : 'analysis.style.slowest')}: <span className={styles.mono}>{String(r.range ?? '')}</span> · {t('analysis.style.run', { from: String(ids[0]), to: String(ids[1]), avg: String(r.averageShotS ?? '—') })}
      </button>
    );
  };
  return (
    <div className={styles.style} data-testid="style-summary">
      <span className={styles.label}>
        {t('analysis.style.lengths')}
        {typeof pace.trend === 'string' && ` · ${t(`analysis.style.pace.${pace.trend}` as MessageKey)}`}
      </span>
      <div className={styles.strip} data-testid="style-strip">
        {shots.map((x) => (
          <Tooltip key={String(x.name)} relationship="label" content={`@${String(x.name)} · ${t('analysis.style.shot', { len: num(x.lengthS).toFixed(2) })}`}>
            <button
              type="button"
              className={mergeClasses(styles.bar, x.edge === true && styles.edgeBar)}
              style={{ width: `${(num(x.lengthS) / total) * 100}%`, height: `${Math.max(8, (num(x.lengthS) / cap) * 100)}%` }}
              onClick={() => onSeek(media, num(x.start))}
              aria-label={`@${String(x.name)}`}
            />
          </Tooltip>
        ))}
      </div>
      {dist && (
        <span>
          {t('analysis.style.spread', { median: String(s.medianShotS ?? '—'), p10: String(dist.p10 ?? '—'), p90: String(dist.p90 ?? '—'), variation: typeof s.variation === 'number' ? t('analysis.style.variation', { v: String(s.variation) }) : '' })}
        </span>
      )}
      {buckets.length > 0 && (
        <div className={styles.buckets}>
          {buckets.map((b) => (
            <div key={String(b.fromS)} className={styles.bucket}>
              <span>{num(b.shots)}</span>
              <span className={styles.bucketBar} style={{ height: `${Math.max(1, (num(b.shots) / most) * 18)}px` }} />
              <span>{b.toS === null ? `≥${String(b.fromS)}s` : `${String(b.fromS)}–${String(b.toS)}s`}</span>
            </div>
          ))}
        </div>
      )}
      {list(pace.quarters).length === 4 && (
        <span>
          <span className={styles.label}>{t('analysis.style.quarters')} </span>
          <span className={styles.mono}>{list(pace.quarters).map((q) => String(q.perMinute)).join(' · ')}</span>
        </span>
      )}
      {run('fastest')}
      {run('slowest')}
      <span>{t('analysis.style.transitions', { cuts: String(num(tr.hardCuts)), dissolves: String(num(tr.dissolves)), fades: String(num(tr.fades)), flashes: String(num(tr.flashes)) })}</span>
      {typeof music.bpm === 'number' ? (
        <span data-testid="style-music">
          {t('analysis.style.music', { bpm: String(music.bpm), share: pct(music.cutsOnBeatShare), chance: pct(music.chanceShare) })}
          {typeof music.cutsOnBarShare === 'number' && t('analysis.style.bar', { share: pct(music.cutsOnBarShare), chance: pct(music.barChanceShare) })}
          {list(music.commonShotBeats).length > 0 && ` · ${t('analysis.style.common', { beats: String(list(music.commonShotBeats)[0]!.beats) })}`}
        </span>
      ) : (
        <span className={styles.muted} data-testid="style-music">
          {t(String(music.reason ?? '').includes('no audio stream') ? 'analysis.style.noAudio' : 'analysis.style.noBeat')}
        </span>
      )}
      <span className={styles.label}>{t('analysis.style.measured')}</span>
    </div>
  );
}

export interface AnalysisPanelProps {
  results: AnalysisResultInfo[];
  shown: Record<LaneKind, boolean>;
  onToggle: (kind: LaneKind) => void;
  /** Go to a frame of a media. */
  onSeek: (media: string, frame: number) => void;
  /** Open the pictures of a result. */
  onView: (info: AnalysisResultInfo) => void;
  /** Describe the edit style of the open media (absent: it has no picture). */
  onStyle?: () => void;
  styleRunning?: boolean;
  /** The open media. */
  media?: string | null;
}

/** One line of key numbers per result; the detail and pictures on demand. */
export function AnalysisPanel({ results, shown, onToggle, onSeek, onView, onStyle, styleRunning, media }: AnalysisPanelProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ file: string; items: Item[] | null; data: Data | null } | null>(null);
  const sorted = [...results].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.writtenAt - a.writtenAt);
  const openInfo = sorted.find((r) => r.file === open) ?? null;

  useEffect(() => {
    if (!openInfo) return setDetail(null);
    let live = true;
    setDetail({ file: openInfo.file, items: null, data: null });
    void api.analysis.read(openInfo.file).then((data) => {
      if (live) setDetail({ file: openInfo.file, items: data ? itemsOf(openInfo.kind, data, t) : [], data: data ?? null });
    });
    return () => {
      live = false;
    };
  }, [openInfo?.file]); // eslint-disable-line react-hooks/exhaustive-deps -- the file names the result

  const hasStyle = sorted.some((r) => r.kind === 'style' && r.media === media);
  const actions =
    onStyle && !hasStyle ? (
      <div className={styles.actions}>
        <Tooltip content={t('analysis.runStyleHint')} relationship="description">
          <Button size="small" icon={styleRunning ? <Spinner size="extra-tiny" /> : <TextBulletListSquare16Regular />} disabled={styleRunning} onClick={onStyle} data-testid="analysis-run-style">
            {t('analysis.runStyle')}
          </Button>
        </Tooltip>
      </div>
    ) : null;
  if (sorted.length === 0)
    return (
      <div className={styles.list} data-testid="analysis-panel">
        <Caption1 className={styles.muted}>{t('analysis.none')}</Caption1>
        {actions}
      </div>
    );
  return (
    <div className={styles.list} data-testid="analysis-panel">
      {sorted.map((info) => {
        const expandable = ['scan', 'sync', 'style', 'track', 'compare'].includes(info.kind);
        const isOpen = open === info.file;
        const lane = LANE_KINDS.includes(info.kind) ? (info.kind as LaneKind) : null;
        const line = analysisLine(info, t);
        const items = isOpen && detail?.file === info.file ? detail.items : null;
        return (
          <div key={info.file} className={styles.row} data-testid={`analysis-row-${info.stem}`} data-media={info.media}>
            <div className={styles.head}>
              {expandable ? (
                <Button
                  size="small"
                  appearance="transparent"
                  icon={isOpen ? <ChevronDown16Regular /> : <ChevronRight16Regular />}
                  onClick={() => setOpen(isOpen ? null : info.file)}
                  aria-label={t(isOpen ? 'analysis.collapse' : 'analysis.expand')}
                  aria-expanded={isOpen}
                  data-testid={`analysis-expand-${info.stem}`}
                />
              ) : (
                <span style={{ width: 24, flexShrink: 0 }} />
              )}
              <Caption1 className={styles.title}>{t(`tasks.kind.${info.kind}` as MessageKey)}</Caption1>
              {info.media !== (info.other ?? info.media) && (
                <Badge size="small" appearance="tint">
                  {info.media}↔{info.other}
                </Badge>
              )}
              <Caption1 className={mergeClasses(styles.line, isOpen && styles.wrap)} title={line}>
                {line}
              </Caption1>
              <span className={styles.tools}>
                {lane && (
                  <Tooltip content={t(shown[lane] ? 'analysis.hideLane' : 'analysis.showLane')} relationship="label">
                    <ToggleButton
                      size="small"
                      appearance="transparent"
                      checked={shown[lane]}
                      icon={shown[lane] ? <Eye16Regular /> : <EyeOff16Regular />}
                      onClick={() => onToggle(lane)}
                      data-testid={`analysis-toggle-${lane}`}
                      data-shown={shown[lane] ? 'true' : 'false'}
                    />
                  </Tooltip>
                )}
                {Object.keys(info.images).length > 0 && (
                  <Tooltip content={t('analysis.view')} relationship="label">
                    <Button size="small" appearance="transparent" icon={<Image16Regular />} onClick={() => onView(info)} data-testid={`analysis-view-${info.stem}`} />
                  </Tooltip>
                )}
              </span>
            </div>
            {isOpen && (
              <div className={styles.detail} data-testid={`analysis-detail-${info.stem}`}>
                {info.kind === 'style' && isOpen && detail?.file === info.file && detail.data && <StyleSummary data={detail.data} media={info.media} onSeek={onSeek} />}
                {items === null ? (
                  <Spinner size="extra-tiny" />
                ) : items.length === 0 ? (
                  <Caption1 className={styles.note}>{t('analysis.noItems')}</Caption1>
                ) : (
                  <>
                    {items.slice(0, MAX_ITEMS).map((it) => (
                      <button key={it.key} type="button" className={mergeClasses(styles.item, it.flagged && info.kind === 'sync' && styles.off)} onClick={() => onSeek(info.media, it.frame)} data-testid="analysis-item" data-frame={it.frame}>
                        <span className={styles.mono}>{it.at}</span>
                        <span>{it.text}</span>
                      </button>
                    ))}
                    {items.length > MAX_ITEMS && <Caption1 className={styles.note}>{t('analysis.more', { n: String(items.length - MAX_ITEMS) })}</Caption1>}
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
      {actions}
    </div>
  );
}
