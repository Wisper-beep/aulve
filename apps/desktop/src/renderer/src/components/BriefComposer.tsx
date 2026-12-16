/**
 * "Send to agent": turns the selection and its annotations into a brief
 * (docs/01-DESIGN.md section 6.3). Prefilled from what is on screen: the
 * selected range, the annotations inside it and their focus tags. Text is
 * optional and complements what was pointed at (section 2.1). Analysis results
 * that exist for the media and the range are attached by default (a summary and
 * the file; nothing is started from here).
 */
import {
  Badge,
  Button,
  Caption1,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Radio,
  RadioGroup,
  Textarea,
  ToggleButton,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import { Bot20Regular } from '@fluentui/react-icons';
import { type AnalysisRef, BRIEF_GOALS, type BriefGoal, FOCUS_TAGS, type NewBrief, createTimeline, resolveAnnotationAt } from '@aulve/core';
import { useEffect, useMemo, useState } from 'react';
import type { AnalysisResultInfo, Annotation, MediaTimeline } from '../../../shared/api';
import { MARK_COLORS, type ResolvedAnnotation, kindKey, markColor, resolveAnnotations, shortId } from '../annotations';
import { type MessageKey, useI18n } from '../i18n';
import { analysisLine } from './AnalysisPanel';

const useStyles = makeStyles({
  surface: { maxWidth: '760px', width: '90vw' },
  content: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, maxHeight: '68vh', overflowY: 'auto', paddingRight: tokens.spacingHorizontalS },
  chips: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS },
  mono: { fontFamily: tokens.fontFamilyMonospace },
  list: { display: 'flex', flexDirection: 'column', border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusMedium, maxHeight: '200px', overflowY: 'auto' },
  row: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, paddingRight: tokens.spacingHorizontalS },
  dot: { width: '10px', height: '10px', borderRadius: '50%', flexShrink: 0 },
  snippet: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: tokens.colorNeutralForeground2, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
  listHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
  kind: { fontWeight: tokens.fontWeightSemibold, whiteSpace: 'nowrap', flexShrink: 0 },
});

/** An analysis result the brief can attach: a current one, or the version an existing brief was sent with. */
interface AnalysisChoice {
  file: string;
  kind: string;
  line: string;
  range: string | null;
  /** Whole media, or a range that overlaps the brief's frames. */
  relevant: boolean;
  /** Only the version the brief already refers to (a newer one exists or it is gone from the list). */
  pinned: boolean;
}

/** A place in the media the brief can be about. */
export interface SourceOption {
  key: 'selection' | 'whole' | 'original';
  media: string;
  /** Frame address in that media. */
  range: string;
}

export interface ComposerInit {
  /** Set when editing an existing brief. */
  id?: string;
  title?: string;
  goal: BriefGoal;
  sourceKey: SourceOption['key'];
  intent: string;
  /** `null`: derive from the included annotations. */
  focus: string[] | null;
  avoid: string[];
  /** `null`: include the annotations that overlap the source. */
  included: string[] | null;
  acceptance: string;
  /** Result files to attach; `null`: the ones for the source's media and range. */
  analysis: string[] | null;
  /** The references of the brief being edited. */
  pinned?: AnalysisRef[];
  /** A small change: the agent need not wait for a confirmed interpretation. */
  skipConfirmation: boolean;
}

export interface BriefComposerProps {
  init: ComposerInit;
  sources: SourceOption[];
  onCancel: () => void;
  /** Resolves true when saved; the dialog then closes. */
  onSubmit: (input: NewBrief, send: boolean) => Promise<boolean>;
}

const api = window.aulve;

export function BriefComposer({ init, sources, onCancel, onSubmit }: BriefComposerProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const [sourceKey, setSourceKey] = useState(init.sourceKey);
  const source = sources.find((s) => s.key === sourceKey) ?? sources[0];
  const [goal, setGoal] = useState<BriefGoal>(init.goal);
  const [title, setTitle] = useState(init.title ?? '');
  const [titleTouched, setTitleTouched] = useState(init.title !== undefined);
  const [intent, setIntent] = useState(init.intent);
  const [focus, setFocus] = useState<string[] | null>(init.focus);
  const [avoid, setAvoid] = useState<string[]>(init.avoid);
  const [included, setIncluded] = useState<string[] | null>(init.included);
  const [acceptance, setAcceptance] = useState(init.acceptance);
  const [skipConfirmation, setSkipConfirmation] = useState(init.skipConfirmation);
  const [picked, setPicked] = useState<string[] | null>(init.analysis);
  const [results, setResults] = useState<AnalysisResultInfo[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void api.analysis.catalog().then((list) => {
      if (live) setResults(list);
    });
    return () => {
      live = false;
    };
  }, []);

  // Timeline and annotations of the source media.
  const [media, setMedia] = useState<{ id: string; timeline: MediaTimeline; annotations: Annotation[] } | null>(null);
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    void Promise.all([api.media.timeline(source.media), api.annotations.list(source.media)]).then(([tl, list]) => {
      if (!cancelled && tl.ok && list.ok) setMedia({ id: source.media, timeline: tl.value, annotations: list.value });
    });
    return () => {
      cancelled = true;
    };
  }, [source?.media]); // eslint-disable-line react-hooks/exhaustive-deps

  const span = useMemo(() => {
    if (!source || !media || media.id !== source.media) return null;
    try {
      return resolveAnnotationAt(source.range, source.media, media.timeline.timeline);
    } catch {
      return null;
    }
  }, [source, media]);
  const candidates: ResolvedAnnotation[] = useMemo(
    () => (media && source && media.id === source.media ? resolveAnnotations(media.annotations, media.id, createTimeline(media.timeline.timeline)) : []),
    [media, source],
  );
  const overlapping = span ? candidates.filter((c) => c.start >= 0 && c.start <= span.end && c.end >= span.start) : [];
  const shown = span ? [...overlapping, ...candidates.filter((c) => (included ?? []).includes(c.a.id) && !overlapping.includes(c))] : [];
  const effectiveIncluded = included ?? overlapping.map((c) => c.a.id);
  const includedItems = candidates.filter((c) => effectiveIncluded.includes(c.a.id));
  const derivedFocus = [...new Set(includedItems.flatMap((c) => c.a.tags))].filter((tag) => !avoid.includes(tag));
  const effectiveFocus = focus ?? derivedFocus;
  const defaultTitle = includedItems.find((c) => c.a.text)?.a.text?.split('\n')[0]?.slice(0, 60) ?? (source ? `${source.media}@${span?.canonical ?? source.range}` : '');
  const shownTitle = titleTouched ? title : defaultTitle;

  // Analysis results of the source media (and comparisons with it as the replica); the brief's own
  // references stay listed when a newer version replaced them.
  const choices: AnalysisChoice[] = useMemo(() => {
    if (!source) return [];
    const out: AnalysisChoice[] = results
      .filter((r) => r.media === source.media || r.other === source.media)
      .map((r) => ({
        file: r.file,
        kind: r.kind,
        line: analysisLine(r, t),
        // Named in front unless the line already says it (contact sheets and tracks do).
        range: r.range && !analysisLine(r, t).includes(r.range.at) ? `${r.media}@${r.range.at}` : null,
        relevant: !r.range || r.media !== source.media || !span || (r.range.start <= span.end && r.range.end >= span.start),
        pinned: false,
      }));
    for (const ref of init.pinned ?? []) {
      if (!out.some((c) => c.file === ref.file)) out.push({ file: ref.file, kind: ref.kind, line: ref.summary, range: ref.range ? `${ref.media}@${ref.range}` : null, relevant: true, pinned: true });
    }
    return out;
  }, [results, source, span, init.pinned, t]);
  const effectivePicks = (picked ?? choices.filter((c) => c.relevant && !c.pinned).map((c) => c.file)).filter((f) => choices.some((c) => c.file === f));

  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const toggleFocus = (tag: string) => {
    setFocus(toggle(effectiveFocus, tag));
    setAvoid((a) => a.filter((x) => x !== tag));
  };
  const toggleAvoid = (tag: string) => {
    setAvoid((a) => toggle(a, tag));
    setFocus(effectiveFocus.filter((x) => x !== tag));
  };

  const submit = async (send: boolean) => {
    if (!source || !shownTitle.trim() || busy) return;
    const keepIds = includedItems.filter((c) => c.a.mark === 'keep').map((c) => c.a.id);
    const input: NewBrief = {
      title: shownTitle.trim(),
      goal,
      sources: [{ media: source.media, range: source.range }],
      intent,
      focus: effectiveFocus,
      avoid,
      annotations: includedItems.filter((c) => c.a.mark !== 'keep').map((c) => c.a.id),
      keep: keepIds,
      analysis: effectivePicks,
      acceptance: acceptance
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
      ...((skipConfirmation || init.skipConfirmation) && { skip_confirmation: skipConfirmation }),
    };
    setBusy(true);
    try {
      await onSubmit(input, send);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open modalType="modal" onOpenChange={(_e, d) => !d.open && onCancel()}>
      <DialogSurface
        className={styles.surface}
        data-testid="brief-composer"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void submit(true);
          }
        }}
      >
        <DialogBody>
          <DialogTitle>{init.id ? t('brief.editTitle', { id: init.id }) : t('brief.composeTitle')}</DialogTitle>
          <DialogContent className={styles.content}>
            <Field label={t('brief.field.title')} required>
              <Input
                value={shownTitle}
                onChange={(_e, d) => {
                  setTitle(d.value);
                  setTitleTouched(true);
                }}
                input={{ 'data-testid': 'brief-title' } as Record<string, string>}
              />
            </Field>
            <Field label={t('brief.field.goal')}>
              <RadioGroup layout="horizontal" value={goal} onChange={(_e, d) => setGoal(d.value as BriefGoal)}>
                {BRIEF_GOALS.map((g) => (
                  <Radio key={g} value={g} label={t(`brief.goal.${g}` as MessageKey)} input={{ 'data-testid': `brief-goal-${g}` } as Record<string, string>} />
                ))}
              </RadioGroup>
            </Field>
            <Field label={t('brief.field.source')}>
              <RadioGroup value={sourceKey} onChange={(_e, d) => setSourceKey(d.value as SourceOption['key'])}>
                {sources.map((s) => (
                  <Radio
                    key={s.key}
                    value={s.key}
                    label={`${t(`brief.source.${s.key}` as MessageKey)} · ${s.media}@${s.key === sourceKey && span ? span.canonical : s.range}`}
                    input={{ 'data-testid': `brief-source-${s.key}` } as Record<string, string>}
                  />
                ))}
              </RadioGroup>
              {span && media && (
                <Caption1 className={styles.muted}>
                  {t('brief.frames', { frames: String(span.end - span.start + 1), first: String(span.start), last: String(span.end) })}
                </Caption1>
              )}
            </Field>
            <Field label={t('brief.field.intent')} hint={t('brief.intentHint')}>
              <Textarea value={intent} resize="vertical" rows={3} onChange={(_e, d) => setIntent(d.value)} textarea={{ 'data-testid': 'brief-intent' } as Record<string, string>} />
            </Field>
            <Field label={t('brief.field.annotations')}>
              {shown.length === 0 ? (
                <Caption1 className={styles.muted}>{t('brief.noAnnotations')}</Caption1>
              ) : (
                <div className={styles.list}>
                  {shown.map((c) => (
                    <div key={c.a.id} className={styles.row}>
                      <Checkbox
                        checked={effectiveIncluded.includes(c.a.id)}
                        onChange={() => setIncluded(toggle(effectiveIncluded, c.a.id))}
                        input={{ 'data-testid': `brief-ann-${c.a.id}` } as Record<string, string>}
                      />
                      <span className={styles.dot} style={{ backgroundColor: markColor(c.a) }} />
                      <span className={styles.mono}>
                        #{shortId(c.a.id)} {t(kindKey(c.a.kind))} · {c.a.at}
                      </span>
                      {c.a.mark === 'keep' && (
                        <Badge size="small" appearance="tint" color="success">
                          {t('ann.mark.keep')}
                        </Badge>
                      )}
                      {c.a.mark === 'change' && (
                        <Badge size="small" appearance="tint" color="warning">
                          {t('ann.mark.change')}
                        </Badge>
                      )}
                      <span className={styles.snippet}>{c.a.text ?? ''}</span>
                    </div>
                  ))}
                </div>
              )}
            </Field>
            <Field label={t('brief.field.analysis')} hint={t('brief.analysisHint')}>
              {choices.length === 0 ? (
                <Caption1 className={styles.muted}>{t('brief.noAnalysis')}</Caption1>
              ) : (
                <>
                  <div className={styles.listHead}>
                    <Button size="small" appearance="subtle" onClick={() => setPicked(choices.map((c) => c.file))} data-testid="brief-analysis-all">
                      {t('brief.analysisAll')}
                    </Button>
                    <Button size="small" appearance="subtle" onClick={() => setPicked([])} data-testid="brief-analysis-none">
                      {t('brief.analysisNone')}
                    </Button>
                  </div>
                  <div className={styles.list} data-testid="brief-analysis">
                    {choices.map((c) => (
                      <div key={c.file} className={styles.row}>
                        <Checkbox
                          checked={effectivePicks.includes(c.file)}
                          onChange={() => setPicked(toggle(effectivePicks, c.file))}
                          input={{ 'data-testid': `brief-analysis-${c.file.split('/').pop()}` } as Record<string, string>}
                        />
                        <span className={styles.kind}>{t(`tasks.kind.${c.kind}` as MessageKey)}</span>
                        {c.pinned && (
                          <Badge size="small" appearance="tint">
                            {t('brief.analysisPinned')}
                          </Badge>
                        )}
                        {!c.relevant && (
                          <Badge size="small" appearance="tint" color="subtle">
                            {t('brief.analysisOther')}
                          </Badge>
                        )}
                        <span className={styles.snippet} title={c.range ? `${c.range} · ${c.line}` : c.line}>
                          {c.range ? `${c.range} · ` : ''}
                          {c.line}
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Field>
            <Field label={t('brief.field.focus')}>
              <div className={styles.chips}>
                {FOCUS_TAGS.map((tag) => (
                  <ToggleButton
                    key={tag}
                    size="small"
                    shape="circular"
                    checked={effectiveFocus.includes(tag)}
                    appearance={effectiveFocus.includes(tag) ? 'primary' : 'secondary'}
                    onClick={() => toggleFocus(tag)}
                    data-testid={`brief-focus-${tag}`}
                  >
                    {t(`ann.tag.${tag}` as MessageKey)}
                  </ToggleButton>
                ))}
              </div>
            </Field>
            <Field label={t('brief.field.avoid')}>
              <div className={styles.chips}>
                {FOCUS_TAGS.map((tag) => (
                  <ToggleButton
                    key={tag}
                    size="small"
                    shape="circular"
                    checked={avoid.includes(tag)}
                    icon={avoid.includes(tag) ? <span className={styles.dot} style={{ backgroundColor: MARK_COLORS.change }} /> : undefined}
                    onClick={() => toggleAvoid(tag)}
                    data-testid={`brief-avoid-${tag}`}
                  >
                    {t(`ann.tag.${tag}` as MessageKey)}
                  </ToggleButton>
                ))}
              </div>
            </Field>
            <Field label={t('brief.field.acceptance')}>
              <Textarea value={acceptance} resize="vertical" rows={2} onChange={(_e, d) => setAcceptance(d.value)} textarea={{ 'data-testid': 'brief-acceptance' } as Record<string, string>} />
            </Field>
            <Field hint={t('brief.skipConfirmationHint')}>
              <Checkbox checked={skipConfirmation} onChange={(_e, d) => setSkipConfirmation(d.checked === true)} label={t('brief.skipConfirmation')} data-testid="brief-skip-confirmation" />
            </Field>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onCancel}>
              {t('brief.cancel')}
            </Button>
            <Button appearance="secondary" disabled={busy || !source || !shownTitle.trim()} onClick={() => void submit(false)} data-testid="brief-save-draft">
              {t('brief.saveDraft')}
            </Button>
            <Button appearance="primary" icon={<Bot20Regular />} disabled={busy || !source || !shownTitle.trim()} onClick={() => void submit(true)} title={t('brief.sendTip')} data-testid="brief-send">
              {t('brief.send')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
