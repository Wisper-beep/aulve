/**
 * Background analyses in the status bar: a compact count with progress, and a popover listing each
 * task (started here or by an agent) with its progress, result or error, and a cancel button.
 */
import { Button, Caption1, Popover, PopoverSurface, PopoverTrigger, ProgressBar, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { Bot16Regular, CheckmarkCircle16Filled, DataHistogram16Regular, Dismiss16Regular, DismissCircle16Regular, ErrorCircle16Filled, Image16Regular, Open16Regular } from '@fluentui/react-icons';
import { useEffect, useMemo, useState } from 'react';
import type { AnalysisTask } from '../../../shared/api';
import { type MessageKey, hasMessage, useI18n } from '../i18n';
import { useShellStyles } from '../styles';

const api = window.aulve;

const useStyles = makeStyles({
  button: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    border: 'none',
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    padding: `0 ${tokens.spacingHorizontalXS}`,
    borderRadius: tokens.borderRadiusSmall,
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  surface: { width: '360px', maxWidth: 'calc(100vw - 32px)', padding: tokens.spacingVerticalM, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS },
  header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: tokens.spacingHorizontalS },
  list: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, maxHeight: '320px', overflowY: 'auto' },
  item: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`, borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground3 },
  row: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  name: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: tokens.fontWeightSemibold },
  meta: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere' },
  error: { color: tokens.colorPaletteRedForeground1, overflowWrap: 'anywhere' },
});

const ACTIVE = new Set<AnalysisTask['state']>(['queued', 'running']);

/** Tasks of the open project, kept up to date from the main process. */
export function useAnalysisTasks(projectDir: string | null): AnalysisTask[] {
  const [tasks, setTasks] = useState<AnalysisTask[]>([]);
  useEffect(() => {
    setTasks([]);
    if (!projectDir) return;
    let live = true;
    const merge = (task: AnalysisTask) =>
      setTasks((list) => {
        const i = list.findIndex((t) => t.taskId === task.taskId);
        if (i < 0) return [...list, task];
        const next = [...list];
        next[i] = task;
        return next;
      });
    const off = api.analysis.onTask((task) => {
      if (task.meta.project === projectDir) merge(task);
    });
    void api.analysis.list().then((list) => {
      if (live) setTasks((current) => [...list.filter((t) => !current.some((c) => c.taskId === t.taskId)), ...current]);
    });
    return () => {
      live = false;
      off();
    };
  }, [projectDir]);
  return tasks;
}

export function TaskStatus({ projectDir, onView }: { projectDir: string | null; /** Open a finished task's pictures (in a tab). */ onView: (task: AnalysisTask) => void }) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const tasks = useAnalysisTasks(projectDir);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);

  const shown = useMemo(() => tasks.filter((x) => !dismissed.has(x.taskId)), [tasks, dismissed]);
  const active = shown.filter((x) => ACTIVE.has(x.state));
  const failed = shown.filter((x) => x.state === 'failed');
  if (shown.length === 0) return null;

  const running = active.filter((x) => x.state === 'running' && x.progress.fraction !== null);
  const percent = running.length ? Math.round((running.reduce((s, x) => s + (x.progress.fraction ?? 0), 0) / running.length) * 100) : null;
  const label = active.length
    ? `${t('tasks.running', { n: String(active.length) })}${percent !== null ? ` · ${percent}%` : ''}`
    : failed.length
      ? t('tasks.failedCount', { n: String(failed.length) })
      : t('tasks.finished', { n: String(shown.length) });
  const clear = () => setDismissed(new Set([...dismissed, ...shown.filter((x) => !ACTIVE.has(x.state)).map((x) => x.taskId)]));

  return (
    <Popover open={open} onOpenChange={(_e, d) => setOpen(d.open)} positioning="above-start" withArrow>
      <PopoverTrigger disableButtonEnhancement>
        <button type="button" className={styles.button} data-testid="task-status" data-active={active.length} data-failed={failed.length} title={t('tasks.title')}>
          {active.length ? <Spinner size="extra-tiny" /> : failed.length ? <ErrorCircle16Filled className={shell.bad} /> : <DataHistogram16Regular />}
          {label}
        </button>
      </PopoverTrigger>
      <PopoverSurface className={styles.surface} data-testid="task-list">
        <div className={styles.header}>
          <Text weight="semibold">{t('tasks.title')}</Text>
          <Button size="small" appearance="subtle" disabled={shown.every((x) => ACTIVE.has(x.state))} onClick={clear} data-testid="task-clear">
            {t('tasks.clear')}
          </Button>
        </div>
        <div className={styles.list}>
          {[...shown].reverse().map((task) => (
            <TaskItem
              key={task.taskId}
              task={task}
              onView={() => {
                setOpen(false);
                onView(task);
              }}
            />
          ))}
        </div>
      </PopoverSurface>
    </Popover>
  );
}

function TaskItem({ task, onView }: { task: AnalysisTask; onView: () => void }) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const [cancelling, setCancelling] = useState(false);
  const pictures = (task.kind === 'frames' || task.kind === 'compare' || task.kind === 'track') && task.state === 'done' && task.result && Object.keys(task.result.files).length > 0;
  const video = task.kind === 'render' && task.state === 'done' && typeof task.result?.summary.file === 'string' ? task.result.summary.file : null;
  const kindKey = `tasks.kind.${task.kind}`;
  const name = hasMessage(kindKey) ? t(kindKey) : task.title;
  const active = ACTIVE.has(task.state);
  const cancel = async () => {
    setCancelling(true);
    await api.analysis.cancel(task.taskId);
    setCancelling(false);
  };
  return (
    <div className={styles.item} data-testid={`task-item-${task.taskId}`} data-state={task.state}>
      <div className={styles.row}>
        {task.state === 'done' && <CheckmarkCircle16Filled className={shell.ok} />}
        {task.state === 'failed' && <ErrorCircle16Filled className={shell.bad} />}
        {task.state === 'cancelled' && <DismissCircle16Regular />}
        <span className={styles.name}>
          {name}
          {task.meta.media ? ` · ${task.meta.media}` : task.meta.piece ? ` · ${task.meta.piece}` : ''}
        </span>
        {task.meta.source === 'agent' && <Bot16Regular aria-label={t('tasks.byAgent')} />}
        {pictures && (
          <Button size="small" appearance="subtle" icon={<Image16Regular />} onClick={onView} data-testid={`task-view-${task.taskId}`}>
            {t('frames.open')}
          </Button>
        )}
        {video && (
          <Button size="small" appearance="subtle" icon={<Open16Regular />} onClick={() => void api.project.openFile(video)} data-testid={`task-open-${task.taskId}`}>
            {t('render.open')}
          </Button>
        )}
        {active && <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} disabled={cancelling} onClick={() => void cancel()} aria-label={t('tasks.cancel')} title={t('tasks.cancel')} data-testid={`task-cancel-${task.taskId}`} />}
      </div>
      {active && <ProgressBar thickness="medium" value={task.state === 'running' && task.progress.fraction !== null ? task.progress.fraction : undefined} />}
      <Caption1 className={styles.meta}>
        {t(`tasks.state.${task.state}` as MessageKey)}
        {task.state === 'running' && task.progress.fraction !== null ? ` · ${Math.round(task.progress.fraction * 100)}%` : ''}
        {active && task.progress.message ? ` · ${task.progress.message}` : ''}
        {task.cached ? ` · ${t('tasks.cached')}` : ''}
        {task.meta.source === 'agent' ? ` · ${t('tasks.byAgent')}` : ''}
      </Caption1>
      {task.error && (
        <Caption1 className={styles.error}>
          {task.error.code}: {task.error.message}
        </Caption1>
      )}
    </div>
  );
}
