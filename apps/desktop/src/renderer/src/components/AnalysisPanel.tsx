/**
 * The analysis section of the right column (docs/01-DESIGN.md section 7): the results that exist for
 * the open media, a line of key numbers each, the detail on demand (sync events, track moves, compare
 * stretches, cuts; a click goes to the frame), the pictures, and whether each kind shows on the
 * timeline. Measurements only: people's annotations and the agent's interpretation have their own
 * places.
 */
import { Badge, Button, Caption1, Spinner, ToggleButton, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ChevronDown16Regular, ChevronRight16Regular, Eye16Regular, EyeOff16Regular, Image16Regular } from '@fluentui/react-icons';
import { useEffect, useState } from 'react';
import type { AnalysisResultInfo, SyncEvent } from '../../../shared/api';
import { type MessageKey, type Translate, useI18n } from '../i18n';
import { syncText } from './Timeline';

const api = window.aulve;

/** Kinds drawn on the timeline, each shown or hidden on its own. */
export type LaneKind = 'scan' | 'audio' | 'sync' | 'track';
const LANE_KINDS: readonly string[] = ['scan', 'audio', 'sync', 'track'];
const ORDER = ['scan', 'audio', 'sync', 'track', 'compare', 'frames'];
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

export interface AnalysisPanelProps {
  results: AnalysisResultInfo[];
  shown: Record<LaneKind, boolean>;
  onToggle: (kind: LaneKind) => void;
  /** Go to a frame of a media. */
  onSeek: (media: string, frame: number) => void;
  /** Open the pictures of a result. */
  onView: (info: AnalysisResultInfo) => void;
}

/** One line of key numbers per result; the detail and pictures on demand. */
export function AnalysisPanel({ results, shown, onToggle, onSeek, onView }: AnalysisPanelProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ file: string; items: Item[] | null } | null>(null);
  const sorted = [...results].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.writtenAt - a.writtenAt);
  const openInfo = sorted.find((r) => r.file === open) ?? null;

  useEffect(() => {
    if (!openInfo) return setDetail(null);
    let live = true;
    setDetail({ file: openInfo.file, items: null });
    void api.analysis.read(openInfo.file).then((data) => {
      if (live) setDetail({ file: openInfo.file, items: data ? itemsOf(openInfo.kind, data, t) : [] });
    });
    return () => {
      live = false;
    };
  }, [openInfo?.file]); // eslint-disable-line react-hooks/exhaustive-deps -- the file names the result

  if (sorted.length === 0) return <Caption1 className={styles.muted}>{t('analysis.none')}</Caption1>;
  return (
    <div className={styles.list} data-testid="analysis-panel">
      {sorted.map((info) => {
        const expandable = ['scan', 'sync', 'track', 'compare'].includes(info.kind);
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
    </div>
  );
}
