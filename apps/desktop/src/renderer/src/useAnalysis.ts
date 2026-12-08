/**
 * The active media's result of one analysis kind (default parameters), with the task computing it:
 * loaded when the media opens, reloaded when a task of that kind finishes for it (started in the
 * window or by the agent over MCP).
 */
import { useEffect, useState } from 'react';
import type { AnalysisTask } from '../../shared/api';

export function useAnalysis<T>(kind: string, projectDir: string | undefined, mediaId: string | null, fingerprint: string | undefined) {
  const [result, setResult] = useState<T | null>(null);
  const [task, setTask] = useState<AnalysisTask | null>(null);
  useEffect(() => {
    setResult(null);
    setTask(null);
    if (!projectDir || !mediaId) return;
    const api = window.aulve;
    let live = true;
    const load = () =>
      void api.analysis.result(mediaId, kind).then((r) => {
        if (live) setResult(r as T | null);
      });
    const ours = (t: AnalysisTask) => t.kind === kind && t.meta.media === mediaId && t.meta.project === projectDir;
    const running = (t: AnalysisTask) => ours(t) && (t.state === 'queued' || t.state === 'running');
    load();
    void api.analysis.list().then((list) => {
      if (live) setTask((current) => current ?? list.filter(running).at(-1) ?? null);
    });
    const off = api.analysis.onTask((t) => {
      if (!ours(t)) return;
      if (running(t)) setTask(t);
      else setTask((current) => (current?.taskId === t.taskId ? null : current));
      if (t.state === 'done') load();
    });
    return () => {
      live = false;
      off();
    };
  }, [kind, projectDir, mediaId, fingerprint]);
  return { result, task, setTask };
}
