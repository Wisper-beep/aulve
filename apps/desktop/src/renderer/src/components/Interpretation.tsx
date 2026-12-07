/**
 * The agent's interpretation of a brief (docs/01-DESIGN.md section 6.4, M1
 * minimal loop): its summary, the concrete changes (timed ones are also drawn
 * on the timeline), assumptions, plan and questions. The person answers the
 * questions and confirms or asks for changes; the agent reads that over MCP.
 */
import { Badge, type BadgeProps, Button, Caption1, Text, Textarea, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowUndo16Regular, Bot16Regular, Checkmark16Regular, ChevronDown16Regular, ChevronRight16Regular, Warning16Regular } from '@fluentui/react-icons';
import type { BriefStatus, FeedbackDecision, InterpElement } from '@aulve/core';
import { useState } from 'react';
import type { Interpretation, NewFeedback } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';
import { useShellStyles } from '../styles';

/** Interpretation elements on the timeline and in the list. */
export const INTERP_COLOR = '#3cc8c8';

const useStyles = makeStyles({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalS,
    padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalM}`,
    borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderLeft: `3px solid ${INTERP_COLOR}`,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow2,
    minWidth: 0,
  },
  head: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' },
  agentIcon: { color: INTERP_COLOR, display: 'flex' },
  meta: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, marginTop: `calc(-1 * ${tokens.spacingVerticalXS})` },
  summary: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: tokens.fontSizeBase300, lineHeight: tokens.lineHeightBase400 },
  caption: { marginTop: tokens.spacingVerticalXS, color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, fontWeight: tokens.fontWeightSemibold },
  rows: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
  row: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: tokens.spacingHorizontalS,
    alignItems: 'baseline',
    padding: `${tokens.spacingVerticalXXS} ${tokens.spacingHorizontalXS}`,
    borderRadius: tokens.borderRadiusMedium,
    fontSize: tokens.fontSizeBase200,
  },
  rowActive: { backgroundColor: 'rgba(60, 200, 200, 0.14)', boxShadow: `inset 2px 0 0 ${INTERP_COLOR}` },
  rowMain: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: tokens.spacingHorizontalS, minWidth: 0, overflowWrap: 'anywhere' },
  rowDetails: { gridColumn: '2', color: tokens.colorNeutralForeground3, fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase100, overflowWrap: 'anywhere' },
  bullets: { margin: 0, paddingLeft: '1.2em', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, fontSize: tokens.fontSizeBase200 },
  muted: { color: tokens.colorNeutralForeground3 },
  mono: { fontFamily: tokens.fontFamilyMonospace },
  text: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
  list: { margin: 0, paddingLeft: '1.2em', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS },
  at: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    color: INTERP_COLOR,
    background: 'none',
    border: 'none',
    padding: 0,
    cursor: 'pointer',
    textDecoration: 'underline dotted',
  },
  swatch: { display: 'inline-block', width: '10px', height: '10px', borderRadius: '2px', border: `1px solid ${tokens.colorNeutralStroke1}`, verticalAlign: 'middle' },
  question: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS },
  actions: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS },
  warn: { display: 'flex', gap: tokens.spacingHorizontalXS, color: tokens.colorPaletteYellowForeground1, wordBreak: 'break-all' },
  historyToggle: { alignSelf: 'flex-start' },
});

const DECISION_COLOR: Record<FeedbackDecision, BadgeProps['color']> = { confirmed: 'success', revise: 'warning', rejected: 'danger' };

function formatTime(iso: string | undefined, language: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(language, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** One line of parameters: from -> to, easing, text, beat. */
function details(el: InterpElement): string {
  const fmt = (o: Record<string, unknown>) =>
    Object.entries(o)
      .map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      .join(', ');
  const parts: string[] = [];
  if (el.from || el.to) parts.push(`${el.from ? fmt(el.from) : '…'} → ${el.to ? fmt(el.to) : '…'}`);
  if (el.easing) parts.push(el.easing);
  if (el.text) parts.push(`“${el.text}”`);
  if (el.beat) parts.push(el.beat);
  return parts.join(' · ');
}

export function InterpretationCard({
  briefId,
  briefStatus,
  interpretation,
  error,
  rejected,
  relativePath,
  focused,
  onRespond,
  onJump,
}: {
  briefId: string;
  briefStatus: BriefStatus;
  interpretation: Interpretation | null;
  /** Message when the file cannot be read. */
  error?: string | undefined;
  /** Why the agent's latest direct write to the file was not taken; responses wait for a good one. */
  rejected?: string | undefined;
  /** interpretations/<id>.interp.json, for the waiting hint. */
  relativePath: string;
  /** Element highlighted from the timeline. */
  focused: number | null;
  onRespond: (feedback: NewFeedback) => Promise<boolean>;
  onJump: (index: number, element: InterpElement) => void;
}) {
  const styles = useStyles();
  const problem = error ?? (interpretation ? undefined : rejected);
  if (problem) {
    return (
      <div className={styles.card} data-testid="interp-card" data-state={error ? 'error' : 'rejected'}>
        <Caption1 className={styles.warn} data-testid={error ? undefined : 'interp-rejected'}>
          <Warning16Regular />
          {problem}
        </Caption1>
      </div>
    );
  }
  if (!interpretation) return briefStatus === 'sent' ? <Waiting relativePath={relativePath} /> : null;
  // Remount per revision so the form starts from that revision's own feedback.
  return (
    <Revision
      key={`${briefId}:${interpretation.revision}`}
      interpretation={interpretation}
      done={briefStatus === 'done'}
      rejected={rejected}
      focused={focused}
      onRespond={onRespond}
      onJump={onJump}
    />
  );
}

function Waiting({ relativePath }: { relativePath: string }) {
  const styles = useStyles();
  const { t } = useI18n();
  return (
    <div className={styles.card} data-testid="interp-card" data-state="waiting">
      <div className={styles.head}>
        <Bot16Regular />
        <Text weight="semibold">{t('interp.title')}</Text>
      </div>
      <Caption1 className={styles.muted}>{t('interp.waiting', { path: relativePath })}</Caption1>
    </div>
  );
}

function Revision({
  interpretation: i,
  done,
  rejected,
  focused,
  onRespond,
  onJump,
}: {
  interpretation: Interpretation;
  done: boolean;
  rejected: string | undefined;
  focused: number | null;
  onRespond: (feedback: NewFeedback) => Promise<boolean>;
  onJump: (index: number, element: InterpElement) => void;
}) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t, language } = useI18n();
  const feedback = i.feedback?.revision === i.revision ? i.feedback : undefined;
  const [answers, setAnswers] = useState<Record<number, string>>(() => Object.fromEntries((feedback?.answers ?? []).map((a) => [a.question, a.text])));
  const [note, setNote] = useState(feedback?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const answerList = Object.entries(answers)
    .map(([q, text]) => ({ question: Number(q), text: text.trim() }))
    .filter((a) => a.text !== '' && a.question < i.questions.length);
  const canRevise = note.trim() !== '' || answerList.length > 0;
  const respond = async (decision: FeedbackDecision) => {
    setBusy(true);
    try {
      await onRespond({ revision: i.revision, decision, answers: answerList, note: note.trim() });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.card} data-testid="interp-card" data-state={feedback ? feedback.decision : 'review'} data-revision={i.revision}>
      <div className={styles.head}>
        <span className={styles.agentIcon}>
          <Bot16Regular />
        </span>
        <Text weight="semibold">{t('interp.title')}</Text>
      </div>
      <span className={styles.meta}>
        {t('interp.revision', { n: String(i.revision) })}
        {i.agent ? ` · ${t('interp.by', { agent: i.agent })}` : ''}
        {i.via === 'file' ? ` · ${t('interp.viaFile')}` : ''}
        {i.written_at ? ` · ${formatTime(i.written_at, language)}` : ''}
      </span>
      {rejected && (
        <Caption1 className={styles.warn} data-testid="interp-rejected">
          <Warning16Regular />
          {rejected}
        </Caption1>
      )}
      <Text className={styles.summary} data-testid="interp-summary">
        {i.summary}
      </Text>

      {i.elements.length > 0 && (
        <>
          <span className={styles.caption}>{t('interp.elements')}</span>
          <ul className={styles.rows} data-testid="interp-elements">
            {i.elements.map((el, k) => (
              // Elements have no id; feedback refers to them by index.
              <li key={k} className={mergeClasses(styles.row, focused === k && styles.rowActive)} data-testid={`interp-element-${k}`} data-focused={focused === k ? 'true' : undefined}>
                <Badge size="small" appearance="tint" color="informative">
                  {t(`interp.kind.${el.kind}` as MessageKey)}
                </Badge>
                <span className={styles.rowMain}>
                  {el.at && el.media && el.frames ? (
                    <button type="button" className={styles.at} title={t('interp.jump', { at: `${el.media}@${el.at}` })} onClick={() => onJump(k, el)} data-testid={`interp-jump-${k}`}>
                      {el.media}@{el.at}
                    </button>
                  ) : el.at ? (
                    <span className={styles.mono}>{el.at}</span>
                  ) : null}
                  {el.color && <span className={styles.swatch} style={{ backgroundColor: el.color }} title={el.color} />}
                  {el.label && <span>{el.label}</span>}
                </span>
                {details(el) && <span className={styles.rowDetails}>{details(el)}</span>}
              </li>
            ))}
          </ul>
        </>
      )}

      {i.assumptions.length > 0 && (
        <>
          <span className={styles.caption}>{t('interp.assumptions')}</span>
          <ul className={styles.bullets} data-testid="interp-assumptions">
            {i.assumptions.map((line) => (
              <li key={line}>
                <Text size={200}>{line}</Text>
              </li>
            ))}
          </ul>
        </>
      )}

      {i.plan.length > 0 && (
        <>
          <span className={styles.caption}>{t('interp.plan')}</span>
          <ol className={styles.bullets} data-testid="interp-plan">
            {i.plan.map((line) => (
              <li key={line}>
                <Text size={200}>{line}</Text>
              </li>
            ))}
          </ol>
        </>
      )}

      {i.questions.length > 0 && (
        <>
          <span className={styles.caption}>{t('interp.questions')}</span>
          {i.questions.map((q, k) => (
            // Answers refer to questions by index.
            <div key={k} className={styles.question}>
              <Text size={200} className={styles.text}>
                {k + 1}. {q}
              </Text>
              <Textarea
                size="small"
                resize="vertical"
                disabled={done || Boolean(rejected)}
                value={answers[k] ?? ''}
                placeholder={t('interp.answerPlaceholder')}
                onChange={(_e, d) => setAnswers((prev) => ({ ...prev, [k]: d.value }))}
                data-testid={`interp-answer-${k}`}
              />
            </div>
          ))}
        </>
      )}

      {feedback && (
        <div className={styles.head} data-testid="interp-feedback" data-decision={feedback.decision}>
          <Badge appearance="tint" color={DECISION_COLOR[feedback.decision]}>
            {t(`interp.decision.${feedback.decision}`)}
          </Badge>
          <Caption1 className={styles.muted}>{formatTime(feedback.at, language)}</Caption1>
          {feedback.decision !== 'confirmed' && <Caption1 className={styles.muted}>{t('interp.awaitingAgent')}</Caption1>}
        </div>
      )}

      {!done && !rejected && (
        <>
          <span className={styles.caption}>{t('interp.note')}</span>
          <Textarea size="small" resize="vertical" value={note} placeholder={t('interp.notePlaceholder')} onChange={(_e, d) => setNote(d.value)} data-testid="interp-note" />
          <div className={styles.actions}>
            <Button size="small" appearance="primary" icon={<Checkmark16Regular />} disabled={busy} onClick={() => void respond('confirmed')} data-testid="interp-confirm">
              {t('interp.confirm')}
            </Button>
            <Button size="small" icon={<ArrowUndo16Regular />} disabled={busy || !canRevise} title={canRevise ? undefined : t('interp.reviseTip')} onClick={() => void respond('revise')} data-testid="interp-revise">
              {t('interp.revise')}
            </Button>
          </div>
        </>
      )}

      {i.history.length > 0 && (
        <>
          <Button
            size="small"
            appearance="transparent"
            className={styles.historyToggle}
            icon={showHistory ? <ChevronDown16Regular /> : <ChevronRight16Regular />}
            onClick={() => setShowHistory((v) => !v)}
            data-testid="interp-history-toggle"
          >
            {t('interp.history', { n: String(i.history.length) })}
          </Button>
          {showHistory && (
            <ul className={styles.list} data-testid="interp-history">
              {[...i.history].reverse().map((h) => (
                <li key={h.revision}>
                  <Caption1>
                    {t('interp.revision', { n: String(h.revision) })} · {h.summary}
                    {h.feedback ? ` — ${t(`interp.decision.${h.feedback.decision}`)}${h.feedback.note ? `: ${h.feedback.note}` : ''}` : ''}
                  </Caption1>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
