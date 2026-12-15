/**
 * Rendering a piece from its tab (docs/01-DESIGN.md section 9.1): a button that opens the render
 * options (format, quality, transparent background, whole piece or the selection), then the render's
 * progress, and once done the file to open or show in its folder. The render itself is a task in
 * the status bar's task list, like an analysis.
 */
import { Button, Caption1, Dropdown, Field, Option, Popover, PopoverSurface, PopoverTrigger, Radio, RadioGroup, Spinner, Switch, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { CheckmarkCircle16Filled, Dismiss16Regular, FolderOpen16Regular, VideoClip16Regular } from '@fluentui/react-icons';
import { ALPHA_CODECS, type AulveErrorInfo, RENDER_CODECS, RENDER_QUALITIES, type RenderCodec, type RenderOptionsInput, type RenderQuality } from '@aulve/core';
import { useMemo, useState } from 'react';
import type { PieceView, Selection } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';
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
});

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
}

export function RenderMenu({ piece, projectDir, selection, beforeRender, onError }: RenderMenuProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<Stored>(loadStored);
  const [useSelection, setUseSelection] = useState(false);
  const [starting, setStarting] = useState(false);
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
        <Caption1>{active.state === 'queued' ? t('render.queued') : t('render.running', { percent: String(percent ?? 0) })}</Caption1>
        <Tooltip content={t('render.cancel')} relationship="label">
          <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} onClick={() => void api.analysis.cancel(active.taskId)} data-testid="render-cancel" />
        </Tooltip>
      </span>
    );
  }

  const file = last?.state === 'done' && last.taskId !== dismissed && typeof last.result?.summary.file === 'string' ? last.result.summary.file : null;
  return (
    <>
      {file && (
        <span className={styles.status} data-testid="render-done" data-file={file}>
          <Tooltip content={t('render.doneOpen', { file })} relationship="label">
            <Button size="small" appearance="subtle" icon={<CheckmarkCircle16Filled className={shell.ok} />} onClick={() => void api.project.openFile(file).then((r) => !r.ok && onError(r.error))} data-testid="render-open" />
          </Tooltip>
          <Tooltip content={t('render.reveal')} relationship="label">
            <Button size="small" appearance="subtle" icon={<FolderOpen16Regular />} onClick={() => void api.project.revealFile(file).then((r) => !r.ok && onError(r.error))} data-testid="render-reveal" />
          </Tooltip>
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
