/**
 * The project's pieces in the window: the list, the built-in templates, and edits to values that
 * show in the preview at once and are written to params.json a moment later (one write per pause,
 * not one per slider step).
 */
import type { AulveErrorInfo, ParamValue, PieceAudio, PieceFormat } from '@aulve/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PieceView, TemplateInfo } from '../../shared/api';

const api = window.aulve;
/** How long after the last change values are written. */
const WRITE_DELAY_MS = 350;

type Edits = Record<string, Record<string, ParamValue>>;

export interface Pieces {
  pieces: PieceView[];
  templates: TemplateInfo[];
  /** Bumped when files of a piece other than params.json change (its page is loaded again). */
  fileVersion: (id: string) => number;
  /** The values a piece shows: its own, with edits not written yet over them. */
  values: (piece: PieceView) => Record<string, ParamValue>;
  setValue: (id: string, key: string, value: ParamValue) => void;
  reset: (id: string, key: string) => void;
  setFormat: (id: string, patch: Partial<PieceFormat>) => void;
  /** The sounds a piece shows: an edit not written yet, or its own. */
  audio: (piece: PieceView) => PieceAudio | undefined;
  setAudio: (id: string, audio: PieceAudio) => void;
  create: (template: string) => Promise<PieceView | null>;
  /** Write the piece's pending edits now (before a render, which reads params.json). */
  flush: (id: string) => Promise<void>;
}

export function usePieces(projectDir: string | null, onError: (error: AulveErrorInfo) => void): Pieces {
  const [pieces, setPieces] = useState<PieceView[]>([]);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [versions, setVersions] = useState<Record<string, number>>({});
  const [edits, setEdits] = useState<Edits>({});
  const editsRef = useRef(edits);
  editsRef.current = edits;
  const [audioEdits, setAudioEdits] = useState<Record<string, PieceAudio>>({});
  const audioRef = useRef(audioEdits);
  audioRef.current = audioEdits;
  const timers = useRef(new Map<string, number>());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const reload = useCallback(() => {
    if (!projectDir) return setPieces([]);
    void api.pieces.list().then((r) => {
      if (r.ok) setPieces(r.value);
    });
  }, [projectDir]);

  useEffect(() => {
    // Edits not written yet belong to the project that is closing: they are dropped with it.
    for (const t of timers.current.values()) window.clearTimeout(t);
    timers.current.clear();
    setEdits({});
    setAudioEdits({});
    setVersions({});
    reload();
    if (projectDir) void api.pieces.templates().then(setTemplates);
  }, [projectDir, reload]);

  useEffect(
    () =>
      api.pieces.onChanged((change) => {
        reload();
        if (change.kind !== 'files') return;
        // Without an id every piece's page is loaded again ('*').
        const key = change.id ?? '*';
        setVersions((v) => ({ ...v, [key]: (v[key] ?? 0) + 1 }));
      }),
    [reload],
  );

  const replace = (piece: PieceView) =>
    setPieces((ps) => (ps.some((p) => p.id === piece.id) ? ps.map((p) => (p.id === piece.id ? piece : p)) : [...ps, piece].sort((a, b) => a.id.localeCompare(b.id))));

  const dropEdits = (id: string, written?: Record<string, ParamValue>) =>
    setEdits((e) => {
      const cur = e[id];
      if (!cur) return e;
      const rest = { ...cur };
      for (const [k, v] of Object.entries(written ?? cur)) if (Object.is(rest[k], v)) delete rest[k];
      const next = { ...e };
      if (Object.keys(rest).length > 0) next[id] = rest;
      else delete next[id];
      return next;
    });

  const flush = (id: string) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    const sent = editsRef.current[id];
    const hasValues = sent !== undefined && Object.keys(sent).length > 0;
    const sentAudio = audioRef.current[id];
    if (!hasValues && !sentAudio) return Promise.resolve();
    return api.pieces.setParams(id, { ...(hasValues && { values: sent }), ...(sentAudio && { audio: sentAudio }) }).then((r) => {
      // A newer sound edit made while this one was written stays.
      if (sentAudio)
        setAudioEdits((a) => {
          if (a[id] !== sentAudio) return a;
          const { [id]: _gone, ...rest } = a;
          return rest;
        });
      if (r.ok) {
        replace(r.value);
        if (hasValues) dropEdits(id, sent);
      } else {
        dropEdits(id);
        onErrorRef.current(r.error);
      }
    });
  };
  const schedule = (id: string) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.set(
      id,
      window.setTimeout(() => void flush(id), WRITE_DELAY_MS),
    );
  };

  return {
    pieces,
    templates,
    fileVersion: (id) => (versions[id] ?? 0) + (versions['*'] ?? 0),
    values: (piece) => ({ ...(piece.values ?? {}), ...(edits[piece.id] ?? {}) }),
    flush,
    setValue: (id, key, value) => {
      setEdits((e) => ({ ...e, [id]: { ...e[id], [key]: value } }));
      schedule(id);
    },
    audio: (piece) => audioEdits[piece.id] ?? piece.audio,
    setAudio: (id, audio) => {
      audioRef.current = { ...audioRef.current, [id]: audio };
      setAudioEdits(audioRef.current);
      schedule(id);
    },
    reset: (id, key) => {
      const cur = editsRef.current[id];
      if (cur && key in cur) {
        const { [key]: _gone, ...rest } = cur;
        editsRef.current = { ...editsRef.current, [id]: rest };
        setEdits(editsRef.current);
      }
      void flush(id).then(() =>
        api.pieces.setParams(id, { reset: [key] }).then((r) => {
          if (r.ok) replace(r.value);
          else onErrorRef.current(r.error);
        }),
      );
    },
    setFormat: (id, patch) => {
      void flush(id).then(() =>
        api.pieces.setParams(id, { format: patch }).then((r) => {
          if (r.ok) replace(r.value);
          else onErrorRef.current(r.error);
        }),
      );
    },
    create: async (template) => {
      const r = await api.pieces.create(template);
      if (!r.ok) {
        onErrorRef.current(r.error);
        return null;
      }
      replace(r.value);
      return r.value;
    },
  };
}
