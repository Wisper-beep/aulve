/**
 * Rendering a piece from its tab (docs/01-DESIGN.md section 9.1): a button that opens the render
 * options (format, quality, transparent background, whole piece or the selection), then the render's
 * progress, and once done a mark (a tick, or a warning when the checks found something) that opens
 * the file's panel: open it, show it in its folder, add it to the media, and what the checks found
 * (section 9.4). The render itself is a task in the status bar's task list, like an analysis.
 */
import { Button, Caption1, Divider, Dropdown, Field, Option, Popover, PopoverSurface, PopoverTrigger, Radio, RadioGroup, Spinner, Switch, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Add16Regular, CheckmarkCircle16Filled, Delete16Regular, Dismiss16Regular, FolderOpen16Regular, Open16Regular, VideoClip16Regular, Warning16Filled } from '@fluentui/react-icons';
import {
  ALPHA_CODECS,
  type AulveErrorInfo,
  RENDER_CODECS,
  RENDER_QUALITIES,
  RENDER_STAGES,
  type FrameRun,
  type RenderChecks,
  type RenderCodec,
  type RenderOptionsInput,
  type RenderQuality,
} from '@aulve/core';
import { useMemo, useState } from 'react';
import type { MediaItem, PieceView, Selection } from '../../../shared/api';
import { type MessageKey, hasMessage, useI18n } from '../i18n';
import { useShellStyles } from '../styles';
import { useAnalysisTasks } from './TaskStatus';

const api = window.aulve;
const STORE_KEY = 'aulve.render.options';

const useStyles = makeStyles({
  surface: { width: '320px', maxWidth: 'calc(100vw - 32px)', padding: tokens.spacingVerticalM, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  row: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  fill: { minWidth: 0, width: '100%' },
  dim: { color: tokens.colorNeutralForeground3 },
  status: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, whiteSpace: 'nowrap', flexShrink: 0 },
  button: { whiteSpace: 'nowrap', flexShrink: 0, minWidth: 'auto' },
  file: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, overflowWrap: 'anywhere' },
  actions: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS },
  checks: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  check: { display: 'flex', alignItems: 'flex-start', gap: tokens.spacingHorizontalXS },
  icon: { flexShrink: 0, marginTop: '2px' },
  warn: { color: tokens.colorPaletteMarigoldForeground1 },
  title: { fontWeight: tokens.fontWeightSemibold },
});

const samePath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
const runList = (runs: FrameRun[]) => runs.map((r) => (r.start === r.end ? String(r.start) : `${r.start}–${r.end}`)).join(', ');
const num = (v: unknown, digits = 1) => (typeof v === 'number' ? v.toFixed(digits) : '—');

interface Stored {
  codec: RenderCodec;
  quality: RenderQuality;
  alpha: boolean;
}

function loadStored(): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Partial<Stored>;
    const codec = RENDER_CODECS.includes(v.codec as RenderCodec) ? (v.codec as RenderCodec) : 'h264';
    const quality = RENDER_QUALITIES.includes(v.quality as RenderQuality) ? (v.quality as RenderQuality) : 'standard';
    return { codec, quality, alpha: v.alpha === true && ALPHA_CODECS.includes(codec) };
  } catch {
    return { codec: 'h264', quality: 'standard', alpha: false };
  }
}

export interface RenderMenuProps {
  piece: PieceView;
  projectDir: string;
  /** The piece timeline's selection, if any. */
  selection: Selection | null;
  /** Write pending parameter edits first: the render reads params.json. */
  beforeRender: () => Promise<void>;
  onError: (error: AulveErrorInfo) => void;
  /** The project's media: whether the render is in it already. */
  media: MediaItem[];
  /** Delete a render (asks first); resolves to something when it was deleted. */
  onDelete?: (file: string) => Promise<unknown>;
  /** Add a finished render (absolute path) to the media. */
  onAddMedia: (file: string) => Promise<void>;
}

export function RenderMenu({ piece, projectDir, selection, beforeRender, onError, media, onAddMedia, onDelete }: RenderMenuProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<Stored>(loadStored);
  const [useSelection, setUseSelection] = useState(false);
  const [starting, setStarting] = useState(false);
  const [resultOpen, setResultOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const tasks = useAnalysisTasks(projectDir);
  const mine = useMemo(() => tasks.filter((x) => x.kind === 'render' && x.meta.piece === piece.id), [tasks, piece.id]);
  const active = mine.find((x) => x.state === 'queued' || x.state === 'running');
  const last = mine.length ? mine[mine.length - 1] : undefined;
  const [dismissed, setDismissed] = useState<string | null>(null);

  const total = piece.format!.durationInFrames;
  const sel = selection && selection.end >= selection.start ? { start: Math.max(0, selection.start), end: Math.min(total - 1, selection.end) } : null;
  const update = (patch: Partial<Stored>) =>
    setOpts((o) => {
      const next = { ...o, ...patch };
      if (next.alpha && !ALPHA_CODECS.includes(next.codec)) {
        if (patch.alpha) next.codec = 'prores';
        else next.alpha = false;
      }
      localStorage.setItem(STORE_KEY, JSON.stringify(next));
      return next;
    });

  const start = async () => {
    setStarting(true);
    try {
      await beforeRender();
      const options: RenderOptionsInput = { codec: opts.codec, quality: opts.quality, alpha: opts.alpha, ...(useSelection && sel && { range: sel }) };
      const r = await api.pieces.render(piece.id, options);
      if (r.ok) setOpen(false);
      else onError(r.error);
    } finally {
      setStarting(false);
    }
  };

  if (active) {
    const percent = active.state === 'running' && active.progress.fraction !== null ? Math.round(active.progress.fraction * 100) : null;
    return (
      <span className={styles.status} data-testid="render-status" data-state={active.state}>
        <Spinner size="extra-tiny" />
        <Caption1>
          {active.state === 'queued'
            ? t('render.queued')
            : active.progress.message === RENDER_STAGES.mix
              ? t('render.stage.mix')
              : active.progress.message === RENDER_STAGES.check
                ? t('render.stage.check')
                : t('render.running', { percent: String(percent ?? 0) })}
        </Caption1>
        <Tooltip content={t('render.cancel')} relationship="label">
          <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} onClick={() => void api.analysis.cancel(active.taskId)} data-testid="render-cancel" />
        </Tooltip>
      </span>
    );
  }

  const result = last?.state === 'done' && last.taskId !== dismissed ? last.result : undefined;
  const file = typeof result?.summary.file === 'string' ? result.summary.file : null;
  const video = result?.files.video;
  const checks = result?.summary.checks as RenderChecks | undefined;
  const warnings = checks?.warnings ?? [];
  const inMedia = video ? media.find((m) => samePath(m.absPath, video)) : undefined;
  const add = async () => {
    if (!video) return;
    setAdding(true);
    try {
      await onAddMedia(video);
    } finally {
      setAdding(false);
    }
  };
  return (
    <>
      {file && (
        <span className={styles.status} data-testid="render-done" data-file={file} data-warnings={warnings.map((w) => w.code).join(' ')}>
          <Popover open={resultOpen} onOpenChange={(_e, d) => setResultOpen(d.open)} positioning="below-end" withArrow>
            <PopoverTrigger disableButtonEnhancement>
              <Tooltip content={t(warnings.length ? 'render.doneWarn' : 'render.doneTip', { file, n: String(warnings.length) })} relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={warnings.length ? <Warning16Filled className={styles.warn} /> : <CheckmarkCircle16Filled className={shell.ok} />}
                  data-testid="render-result"
                />
              </Tooltip>
            </PopoverTrigger>
            <PopoverSurface className={styles.surface} data-testid="render-result-panel">
              <span className={styles.file}>{file}</span>
              <div className={styles.actions}>
                <Button size="small" icon={<Open16Regular />} onClick={() => void api.project.openFile(file).then((r) => !r.ok && onError(r.error))} data-testid="render-open">
                  {t('render.open')}
                </Button>
                <Button size="small" icon={<FolderOpen16Regular />} onClick={() => void api.project.revealFile(file).then((r) => !r.ok && onError(r.error))} data-testid="render-reveal">
                  {t('render.reveal')}
                </Button>
                {inMedia ? (
                  <Caption1 className={styles.dim} data-testid="render-in-media" data-media={inMedia.ref.id}>
                    {t('render.inMedia', { id: inMedia.ref.id })}
                  </Caption1>
                ) : (
                  <Tooltip content={t('render.addMediaHint')} relationship="description">
                    <Button size="small" icon={<Add16Regular />} disabled={adding || !video} onClick={() => void add()} data-testid="render-add-media">
                      {t('render.addMedia')}
                    </Button>
                  </Tooltip>
                )}
              </div>
              <Divider />
              <CheckList checks={checks} alpha={result?.summary.alpha === true} />
              {onDelete && last && (
                <>
                  <Divider />
                  <div className={styles.actions}>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<Delete16Regular />}
                      onClick={() => {
                        setResultOpen(false);
                        void onDelete(file).then((done) => done && setDismissed(last.taskId));
                      }}
                      data-testid="render-delete"
                    >
                      {t('del.menu.render')}
                    </Button>
                  </div>
                </>
              )}
            </PopoverSurface>
          </Popover>
        </span>
      )}
      {last?.state === 'failed' && last.taskId !== dismissed && (
        <Tooltip content={`${last.error?.code ?? ''}: ${last.error?.message ?? ''}`} relationship="description">
          <Caption1 className={mergeClasses(shell.bad, styles.status)} data-testid="render-failed" data-error={`${last.error?.code ?? ''}: ${last.error?.message ?? ''}`} onClick={() => setDismissed(last.taskId)}>
            {t('render.failed')}
          </Caption1>
        </Tooltip>
      )}
      <Popover open={open} onOpenChange={(_e, d) => setOpen(d.open)} positioning="below-end" withArrow trapFocus>
        <PopoverTrigger disableButtonEnhancement>
          <Button size="small" appearance="primary" className={styles.button} icon={<VideoClip16Regular />} data-testid="render-open-menu">
            {t('render.button')}
          </Button>
        </PopoverTrigger>
        <PopoverSurface className={styles.surface} data-testid="render-menu">
          <Field label={t('render.format')}>
            <Dropdown
              className={styles.fill}
              value={t(`render.codec.${opts.codec}` as MessageKey)}
              selectedOptions={[opts.codec]}
              onOptionSelect={(_e, d) => update({ codec: d.optionValue as RenderCodec })}
              data-testid="render-codec"
            >
              {RENDER_CODECS.map((c) => (
                <Option key={c} value={c} disabled={opts.alpha && !ALPHA_CODECS.includes(c)} data-testid={`render-codec-${c}`}>
                  {t(`render.codec.${c}` as MessageKey)}
                </Option>
              ))}
            </Dropdown>
          </Field>
          <Field label={t('render.quality')}>
            <RadioGroup layout="horizontal" value={opts.quality} onChange={(_e, d) => update({ quality: d.value as RenderQuality })} data-testid="render-quality">
              {RENDER_QUALITIES.map((q) => (
                <Radio key={q} value={q} label={t(`render.quality.${q}` as MessageKey)} data-testid={`render-quality-${q}`} />
              ))}
            </RadioGroup>
          </Field>
          <Field hint={t('render.alphaHint')}>
            <Switch checked={opts.alpha} onChange={(_e, d) => update({ alpha: d.checked })} label={t('render.alpha')} data-testid="render-alpha" />
          </Field>
          <Field label={t('render.range')}>
            <RadioGroup value={useSelection && sel ? 'selection' : 'all'} onChange={(_e, d) => setUseSelection(d.value === 'selection')} data-testid="render-range">
              <Radio value="all" label={t('render.range.all', { n: String(total) })} />
              <Radio value="selection" disabled={!sel} label={sel ? t('render.range.selection', { n: String(sel.end - sel.start + 1) }) : t('render.range.noSelection')} data-testid="render-range-selection" />
            </RadioGroup>
          </Field>
          <Caption1 className={styles.dim}>{t('render.where')}</Caption1>
          <div className={styles.row}>
            <span className={shell.spacer} />
            <Button appearance="primary" disabled={starting} onClick={() => void start()} data-testid="render-start">
              {t('render.start')}
            </Button>
          </div>
        </PopoverSurface>
      </Popover>
    </>
  );
}

/** What the checks of a finished render found: warnings first, then the measures. */
function CheckList({ checks, alpha }: { checks: RenderChecks | undefined; alpha: boolean }) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  if (!checks) return null;
  const line = (key: string, icon: 'ok' | 'warn' | null, text: string) => (
    <div key={key} className={styles.check} data-check={key}>
      {icon === 'warn' ? <Warning16Filled className={mergeClasses(styles.icon, styles.warn)} /> : icon === 'ok' ? <CheckmarkCircle16Filled className={mergeClasses(styles.icon, shell.ok)} /> : null}
      <Caption1>{text}</Caption1>
    </div>
  );
  const items = [];
  if (checks.error) items.push(line('error', 'warn', t('render.checks.failed', { message: checks.error.message })));
  for (const w of checks.warnings) {
    const data = Object.fromEntries(Object.entries(w.data ?? {}).map(([k, v]) => [k, typeof v === 'number' ? String(Math.round(v * 10) / 10) : String(v ?? '—')]));
    items.push(line(`warn-${w.code}`, 'warn', hasMessage(`render.warn.${w.code}`) ? t(`render.warn.${w.code}` as MessageKey, data) : w.message));
  }
  if (!checks.error && checks.warnings.length === 0) items.push(line('ok', 'ok', t('render.checks.ok')));
  if (checks.frameRuns.length) items.push(line('runs', null, t(alpha ? 'render.checks.empty' : 'render.checks.black', { list: runList(checks.frameRuns) })));
  items.push(
    checks.sound
      ? line('sound', null, t('render.checks.loudness', { lufs: num(checks.sound.integrated), peak: num(checks.sound.truePeakDb) }))
      : line('sound', null, t('render.checks.silent')),
  );
  if (checks.sync && 'summary' in checks.sync) {
    const s = checks.sync.summary;
    items.push(line('sync', null, t('render.checks.sync', { measured: String(s.measured ?? 0), events: String(s.events ?? 0), ms: num(s.medianOffsetMs) })));
    if (typeof s.cutsOnBeat === 'number') items.push(line('beat', null, t('render.checks.onBeat', { n: String(s.cutsOnBeat), cuts: String(s.cuts ?? 0) })));
  } else if (checks.sync && 'error' in checks.sync) {
    items.push(line('sync', null, t('render.checks.syncFailed', { message: checks.sync.error.message })));
  }
  return (
    <div className={styles.checks} data-testid="render-checks">
      <Caption1 className={styles.title}>{t('render.checks')}</Caption1>
      {items}
    </div>
  );
}
