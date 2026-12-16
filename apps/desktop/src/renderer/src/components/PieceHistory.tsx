/**
 * A piece's edit history (docs/01-DESIGN.md section 9.5), under "History" in the parameter panel:
 * every step newest first (who, when, what changed), the differences between a step and the one
 * before it (or another step, with Ctrl+click), and restoring any step, which is a new step itself.
 */
import { Badge, Button, Caption1, Spinner, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowUndo16Regular } from '@fluentui/react-icons';
import { type AulveErrorInfo, localize } from '@aulve/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { HistoryDiff, HistoryStepInfo, PieceView } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';

const api = window.aulve;

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  list: { display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: '45vh', overflowY: 'auto' },
  step: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    gap: '2px',
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`,
    border: 'none',
    borderRadius: tokens.borderRadiusMedium,
    background: 'none',
    color: tokens.colorNeutralForeground1,
    textAlign: 'left',
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
  },
  selected: {
    backgroundColor: tokens.colorSubtleBackgroundSelected,
    boxShadow: `inset 3px 0 0 ${tokens.colorBrandBackground}`,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundSelected },
  },
  base: { boxShadow: `inset 3px 0 0 ${tokens.colorNeutralStroke1}` },
  top: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  n: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground3, flexShrink: 0 },
  who: { fontWeight: tokens.fontWeightSemibold, flexShrink: 0 },
  grow: { flexGrow: 1 },
  muted: { color: tokens.colorNeutralForeground3 },
  what: { color: tokens.colorNeutralForeground2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  diff: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, paddingTop: tokens.spacingVerticalS, borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
  diffHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS },
  values: { display: 'grid', gridTemplateColumns: 'minmax(0, auto) minmax(0, 1fr)', columnGap: tokens.spacingHorizontalS, rowGap: '2px', fontSize: tokens.fontSizeBase200 },
  key: { color: tokens.colorNeutralForeground3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  change: { display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0, flexWrap: 'wrap', fontFamily: tokens.fontFamilyMonospace },
  before: { color: tokens.colorPaletteRedForeground1, textDecorationLine: 'line-through', overflowWrap: 'anywhere' },
  after: { color: tokens.colorPaletteGreenForeground1, overflowWrap: 'anywhere' },
  swatch: { display: 'inline-block', width: '10px', height: '10px', borderRadius: '2px', border: `1px solid ${tokens.colorNeutralStroke1}`, verticalAlign: 'middle' },
  file: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
  fileHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  lines: {
    margin: 0,
    padding: tokens.spacingVerticalXS,
    overflowX: 'auto',
    maxHeight: '30vh',
    backgroundColor: tokens.colorNeutralBackground3,
    borderRadius: tokens.borderRadiusMedium,
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: '11px',
    lineHeight: '16px',
  },
  line: { whiteSpace: 'pre', minHeight: '16px' },
  add: { backgroundColor: tokens.colorPaletteGreenBackground1, color: tokens.colorPaletteGreenForeground1 },
  del: { backgroundColor: tokens.colorPaletteRedBackground1, color: tokens.colorPaletteRedForeground1 },
  gap: { color: tokens.colorNeutralForeground3 },
});

/** Control+click is a right click on macOS: there the key is Command. */
const COMPARE_KEY = /Mac/.test(navigator.userAgent) ? '⌘' : 'Ctrl';

function formatWhen(iso: string, language: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString(language) : d.toLocaleString(language, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export interface PieceHistoryProps {
  piece: PieceView;
  /** Write edits not written yet, before a restore replaces the files. */
  beforeRestore: () => Promise<void>;
  onRestored: (step: HistoryStepInfo) => void;
  onError: (error: AulveErrorInfo) => void;
}

export function PieceHistory({ piece, beforeRestore, onRestored, onError }: PieceHistoryProps) {
  const styles = useStyles();
  const { t, language } = useI18n();
  const [steps, setSteps] = useState<HistoryStepInfo[] | null>(null);
  /** The step looked at, and the one it is compared with (null: the step before it). */
  const [picked, setPicked] = useState<{ n: number; base: number | null } | null>(null);
  const [diff, setDiff] = useState<HistoryDiff | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void api.pieces.history(piece.id).then((r) => {
      if (r.ok) setSteps(r.value);
      else onError(r.error);
    });
  }, [piece.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setSteps(null);
    setPicked(null);
    load();
  }, [load]);
  useEffect(() => api.pieces.onHistory((id) => id === piece.id && load()), [piece.id, load]);

  const latest = steps?.[steps.length - 1];
  const sel = steps?.find((s) => s.n === (picked?.n ?? latest?.n)) ?? null;
  const baseN = picked?.base ?? (sel ? steps!.filter((s) => s.n < sel.n).pop()?.n ?? null : null);
  useEffect(() => {
    setDiff(null);
    if (!sel || baseN === null) return;
    const [a, b] = baseN < sel.n ? [baseN, sel.n] : [sel.n, baseN];
    let live = true;
    void api.pieces.historyDiff(piece.id, a, b).then((r) => {
      if (!live) return;
      if (r.ok) setDiff(r.value);
      else onError(r.error);
    });
    return () => {
      live = false;
    };
  }, [piece.id, sel?.n, baseN, steps]); // eslint-disable-line react-hooks/exhaustive-deps

  const labels = useMemo(() => new Map((piece.params ?? []).map((p) => [p.key, localize(p.label, language) || p.key])), [piece.params, language]);
  const label = (key: string) => labels.get(key) ?? key;

  const who = (s: HistoryStepInfo) => (s.by === 'agent' && s.client ? `${t('hist.by.agent')} · ${s.client}` : t(`hist.by.${s.by}` as MessageKey));
  const what = (s: HistoryStepInfo) => {
    if (s.kind === 'baseline') return t('hist.kind.baseline');
    if (s.kind === 'create') return t('hist.kind.create');
    const parts = [...s.changes.values.map(label), ...(s.changes.format ? [t('hist.format')] : []), ...(s.changes.audio ? [t('hist.audio')] : []), ...s.changes.files];
    const list = parts.join(t('list.sep')) || t('hist.nothing');
    return s.kind === 'restore' ? `${t('hist.kind.restore', { n: String(s.from ?? '?') })} · ${list}` : list;
  };

  const restore = async (n: number) => {
    setBusy(true);
    try {
      await beforeRestore();
      const r = await api.pieces.restore(piece.id, n);
      if (!r.ok) return onError(r.error);
      setPicked(null);
      onRestored(r.value);
      load();
    } finally {
      setBusy(false);
    }
  };

  if (!steps) return <Spinner size="tiny" />;
  if (steps.length === 0) return <Caption1 className={styles.muted}>{t('hist.empty')}</Caption1>;
  return (
    <div className={styles.root} data-testid="history">
      <Caption1 className={styles.muted}>{t('hist.compareHint', { mod: COMPARE_KEY })}</Caption1>
      <div className={styles.list} role="listbox" aria-label={t('params.tab.history')}>
        {[...steps].reverse().map((s) => (
          <button
            key={s.n}
            type="button"
            role="option"
            aria-selected={s.n === sel?.n}
            className={mergeClasses(styles.step, s.n === sel?.n && styles.selected, s.n === baseN && s.n !== sel?.n && styles.base)}
            onClick={(e) => setPicked(e.ctrlKey || e.metaKey ? { n: sel?.n ?? s.n, base: s.n === sel?.n ? null : s.n } : { n: s.n, base: null })}
            data-testid="history-step"
            data-n={s.n}
            data-by={s.by}
            data-kind={s.kind}
          >
            <span className={styles.top}>
              <span className={styles.n}>#{s.n}</span>
              <span className={styles.who}>{who(s)}</span>
              {s.brief && (
                <Badge size="small" appearance="outline">
                  {s.brief}
                </Badge>
              )}
              <span className={styles.grow} />
              {s.n === latest?.n && (
                <Badge size="small" appearance="tint" color="brand">
                  {t('hist.current')}
                </Badge>
              )}
              <Caption1 className={styles.muted}>{formatWhen(s.at, language)}</Caption1>
            </span>
            <Caption1 className={styles.what} title={what(s)}>
              {what(s)}
            </Caption1>
          </button>
        ))}
      </div>
      {sel && (
        <div className={styles.diff} data-testid="history-diff" data-a={diff?.a} data-b={diff?.b}>
          <div className={styles.diffHead}>
            <Caption1 className={styles.grow}>{baseN !== null ? t('hist.diffTitle', { a: String(Math.min(baseN, sel.n)), b: String(Math.max(baseN, sel.n)) }) : what(sel)}</Caption1>
            {sel.n !== latest?.n && (
              <Button size="small" icon={<ArrowUndo16Regular />} disabled={busy} onClick={() => void restore(sel.n)} data-testid="history-restore">
                {t('hist.restore')}
              </Button>
            )}
          </div>
          {diff && <DiffView diff={diff} label={label} />}
        </div>
      )}
    </div>
  );
}

function DiffView({ diff, label }: { diff: HistoryDiff; label: (key: string) => string }) {
  const styles = useStyles();
  const { t } = useI18n();
  const show = (v: unknown) => {
    if (v === undefined) return <span>{t('hist.default')}</span>;
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    const color = typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v);
    return (
      <>
        {color && <span className={styles.swatch} style={{ backgroundColor: v }} />}
        {text}
      </>
    );
  };
  const nothing = !diff.values.length && !diff.format && !diff.audio && !diff.files.length;
  if (nothing) return <Caption1>{t('hist.nothing')}</Caption1>;
  return (
    <>
      {(diff.values.length > 0 || diff.format || diff.audio) && (
        <div className={styles.values}>
          {diff.values.map((v) => (
            <Row key={v.key} name={label(v.key)} before={show(v.before)} after={show(v.after)} testId={v.key} />
          ))}
          {diff.format && <Row name={t('hist.format')} before={show(diff.format.before ?? undefined)} after={show(diff.format.after ?? undefined)} testId="@format" />}
          {diff.audio && <Row name={t('hist.audio')} before={<span>{tracks(diff.audio.before, t)}</span>} after={<span>{tracks(diff.audio.after, t)}</span>} testId="@audio" />}
        </div>
      )}
      {diff.files.map((f) => (
        <div key={f.path} className={styles.file} data-testid="history-file" data-path={f.path} data-change={f.change}>
          <span className={styles.fileHead}>
            <Badge size="small" appearance="tint" color={f.change === 'added' ? 'success' : f.change === 'removed' ? 'danger' : 'informative'}>
              {t(`hist.file.${f.change}` as MessageKey)}
            </Badge>
            {f.path}
          </span>
          {f.binary && <Caption1>{t('hist.binary')}</Caption1>}
          {f.tooLarge && <Caption1>{t('hist.tooLarge')}</Caption1>}
          {f.lines && (
            <pre className={styles.lines}>
              {f.lines.map((l, i) => (
                <div key={i} className={mergeClasses(styles.line, l.op === '+' && styles.add, l.op === '-' && styles.del, l.op === '@' && styles.gap)}>
                  {l.op === '@' ? '⋯' : `${l.op} ${l.text}`}
                </div>
              ))}
            </pre>
          )}
        </div>
      ))}
    </>
  );
}

function Row({ name, before, after, testId }: { name: string; before: React.ReactNode; after: React.ReactNode; testId: string }) {
  const styles = useStyles();
  return (
    <>
      <span className={styles.key} title={name}>
        {name}
      </span>
      <span className={styles.change} data-testid="history-value" data-key={testId}>
        <span className={styles.before}>{before}</span>→<span className={styles.after}>{after}</span>
      </span>
    </>
  );
}

/** A sound setting as a short text: how many sounds, and the loudness target. */
function tracks(audio: unknown, t: ReturnType<typeof useI18n>['t']): string {
  const a = audio as { tracks?: unknown[]; loudness?: { normalize?: boolean; target?: number } } | null;
  if (!a) return t('hist.default');
  const n = Array.isArray(a.tracks) ? a.tracks.length : 0;
  const loud = a.loudness?.normalize === false ? t('hist.loudnessOff') : `${a.loudness?.target ?? -14} LUFS`;
  return `${t('hist.sounds', { n: String(n) })} · ${loud}`;
}
