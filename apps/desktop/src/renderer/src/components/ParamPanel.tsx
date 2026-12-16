/**
 * A piece's parameters (docs/01-DESIGN.md section 9.2): one control per parameter, by type, in the
 * template's groups, and the piece's format. Changes show in the preview at once and are written
 * to params.json shortly after (the window decides when); the same values an agent sets over MCP.
 */
import {
  Button,
  Caption1,
  Dropdown,
  Input,
  Option,
  Slider,
  Subtitle2,
  Switch,
  Tab,
  TabList,
  Textarea,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
} from '@fluentui/react-components';
import { ArrowUndo16Regular, Warning16Regular } from '@fluentui/react-icons';
import { CSS_EASINGS, type ParamDef, type ParamValue, type PieceAudio, type PieceFormat, isEasing, localize, parseEasing, parseFps } from '@aulve/core';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { MediaItem, PieceView } from '../../../shared/api';
import { hasMessage, useI18n } from '../i18n';
import { useShellStyles } from '../styles';
import { AudioSection } from './AudioSection';
import { PieceHistory, type PieceHistoryProps } from './PieceHistory';

const useStyles = makeStyles({
  head: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, minWidth: 0 },
  id: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  desc: { color: tokens.colorNeutralForeground3 },
  group: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, paddingTop: tokens.spacingVerticalS, borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
  groupTitle: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, fontWeight: tokens.fontWeightSemibold, textTransform: 'uppercase', letterSpacing: '0.04em' },
  row: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
  rowHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, minHeight: '22px' },
  name: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  changed: { fontWeight: tokens.fontWeightSemibold },
  line: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  slider: { flexGrow: 1, minWidth: '60px' },
  num: { width: '76px', flexShrink: 0 },
  unit: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, minWidth: '14px' },
  swatch: { width: '32px', height: '28px', padding: 0, border: `1px solid ${tokens.colorNeutralStroke1}`, borderRadius: tokens.borderRadiusMedium, backgroundColor: 'transparent', cursor: 'pointer', flexShrink: 0 },
  grow: { flexGrow: 1, minWidth: 0 },
  curve: { flexShrink: 0, color: tokens.colorBrandForeground1 },
  hint: { color: tokens.colorNeutralForeground3 },
  bad: { color: tokens.colorPaletteRedForeground1 },
  issues: { display: 'flex', gap: tokens.spacingHorizontalXS, color: tokens.colorPaletteYellowForeground1, fontSize: tokens.fontSizeBase200 },
  formatGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: tokens.spacingHorizontalS, minWidth: 0 },
  fill: { minWidth: 0, width: '100%' },
});

/** Group names the built-in templates use, translated; others are shown as written. */
const KNOWN_GROUPS = ['text', 'look', 'motion', 'layout', 'timing', 'media', 'data'];
const FPS_PRESETS = ['24', '25', '30000/1001', '30', '50', '60'];

export interface ParamPanelProps {
  piece: PieceView;
  values: Record<string, ParamValue>;
  media: MediaItem[];
  /** A value changed (the preview updates at once; the window writes it soon). */
  onValue: (key: string, value: ParamValue) => void;
  onReset: (key: string) => void;
  onFormat: (patch: Partial<PieceFormat>) => void;
  /** The piece's sounds (an edit not written yet, or its own). */
  audio?: PieceAudio | undefined;
  onAudio?: (audio: PieceAudio) => void;
  /** The edit history, under "History" (absent: parameters only). */
  history?: Omit<PieceHistoryProps, 'piece'>;
}

export function ParamPanel({ piece, values, media, onValue, onReset, onFormat, audio, onAudio, history }: ParamPanelProps) {
  const styles = useStyles();
  const [view, setView] = useState<'params' | 'history'>('params');
  const shell = useShellStyles();
  const { t, language } = useI18n();
  const params = piece.params ?? [];
  const groups = useMemo(() => {
    const out: { key: string; items: ParamDef[] }[] = [];
    for (const p of params) {
      const key = p.group ?? '';
      let g = out.find((x) => x.key === key);
      if (!g) out.push((g = { key, items: [] }));
      g.items.push(p);
    }
    return out;
  }, [params]);
  const groupTitle = (key: string) => {
    if (key === '') return t('params.general');
    const k = `params.group.${key}`;
    return KNOWN_GROUPS.includes(key) && hasMessage(k) ? t(k) : key;
  };

  return (
    <section className={shell.section} data-testid="param-panel" data-piece={piece.id}>
      <div className={styles.head}>
        <Subtitle2>{localize(piece.name, language) || piece.id}</Subtitle2>
        <span className={styles.id}>
          {piece.path} · {piece.template}
        </span>
        {piece.description && <Caption1 className={styles.desc}>{localize(piece.description, language)}</Caption1>}
      </div>
      {history && (
        <TabList size="small" selectedValue={view} onTabSelect={(_e, d) => setView(d.value as 'params' | 'history')} data-testid="param-view">
          <Tab value="params" data-testid="param-view-params">
            {t('params.tab.params')}
          </Tab>
          <Tab value="history" data-testid="param-view-history">
            {t('params.tab.history')}
          </Tab>
        </TabList>
      )}
      {history && view === 'history' ? <PieceHistory piece={piece} {...history} /> : paramsBody()}
    </section>
  );

  /** Called, not rendered as a component, so the controls keep their state and focus. */
  function paramsBody() {
    return (
      <>
      {piece.issues.length > 0 && (
        <div className={styles.issues} data-testid="param-issues">
          <Warning16Regular />
          <span>{piece.issues.join('; ')}</span>
        </div>
      )}
      {groups.map((g) => (
        <div key={g.key} className={styles.group}>
          <span className={styles.groupTitle}>{groupTitle(g.key)}</span>
          {g.items.map((def) => (
            <ParamRow key={def.key} def={def} value={values[def.key] ?? null} media={media} onValue={onValue} onReset={onReset} />
          ))}
        </div>
      ))}
      {piece.format && onAudio && <AudioSection audio={audio} format={piece.format} media={media} onAudio={onAudio} />}
      {piece.format && <FormatSection format={piece.format} onFormat={onFormat} />}
      </>
    );
  }
}

function ParamRow({ def, value, media, onValue, onReset }: { def: ParamDef; value: ParamValue; media: MediaItem[]; onValue: ParamPanelProps['onValue']; onReset: ParamPanelProps['onReset'] }) {
  const styles = useStyles();
  const { t, language } = useI18n();
  const changed = JSON.stringify(value) !== JSON.stringify(def.default);
  const label = localize(def.label, language) || def.key;
  const set = (v: ParamValue) => onValue(def.key, v);
  let control: ReactNode;
  switch (def.type) {
    case 'number':
    case 'integer':
      control = <NumberControl def={def} value={typeof value === 'number' ? value : (def.default as number)} onChange={set} />;
      break;
    case 'boolean':
      control = <Switch checked={value === true} onChange={(_e, d) => set(d.checked)} data-testid={`param-${def.key}`} />;
      break;
    case 'text':
      control = <TextControl multiline={def.multiline === true} maxLength={def.maxLength} value={typeof value === 'string' ? value : ''} onChange={set} testId={`param-${def.key}`} />;
      break;
    case 'color':
      control = <ColorControl value={typeof value === 'string' ? value : def.default} onChange={set} testId={`param-${def.key}`} />;
      break;
    case 'choice':
      control = (
        <Dropdown
          size="small"
          className={styles.fill}
          value={localize(def.options.find((o) => o.value === value)?.label, language) || String(value ?? '')}
          selectedOptions={typeof value === 'string' ? [value] : []}
          onOptionSelect={(_e, d) => d.optionValue !== undefined && set(d.optionValue)}
          data-testid={`param-${def.key}`}
        >
          {def.options.map((o) => (
            <Option key={o.value} value={o.value}>
              {localize(o.label, language) || o.value}
            </Option>
          ))}
        </Dropdown>
      );
      break;
    case 'media': {
      const accepted = media.filter((m) => m.status === 'ok' && m.summary && (!def.accept || (m.summary.hasVideo ? def.accept.includes('video') : def.accept.includes('audio'))));
      control = (
        <Dropdown
          size="small"
          className={styles.fill}
          value={value ? `${value}` : t('params.noMedia')}
          selectedOptions={[typeof value === 'string' ? value : '']}
          onOptionSelect={(_e, d) => set(d.optionValue ? d.optionValue : null)}
          data-testid={`param-${def.key}`}
        >
          <Option value="">{t('params.noMedia')}</Option>
          {accepted.map((m) => (
            <Option key={m.ref.id} value={m.ref.id} text={m.ref.id}>
              {`${m.ref.id} · ${m.ref.label ?? m.absPath.split(/[\\/]/).pop()}`}
            </Option>
          ))}
        </Dropdown>
      );
      break;
    }
    case 'easing':
      control = <EasingControl value={typeof value === 'string' ? value : def.default} onChange={set} testId={`param-${def.key}`} />;
      break;
  }
  return (
    <div className={styles.row} data-param={def.key}>
      <div className={styles.rowHead}>
        <Caption1 className={mergeClasses(styles.name, changed && styles.changed)} title={def.key}>
          {label}
        </Caption1>
        {changed && (
          <Tooltip content={t('params.reset')} relationship="label">
            <Button size="small" appearance="transparent" icon={<ArrowUndo16Regular />} onClick={() => onReset(def.key)} data-testid={`param-reset-${def.key}`} />
          </Tooltip>
        )}
      </div>
      {control}
      {def.description && <Caption1 className={styles.hint}>{localize(def.description, language)}</Caption1>}
    </div>
  );
}

/** Text typed in a field, applied on Enter or when the field loses focus; Escape puts it back. */
function useDraft(value: string): [string, (v: string) => void, () => void] {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return [draft, setDraft, () => setDraft(value)];
}

export function NumberControl({ def, value, onChange }: { def: Extract<ParamDef, { type: 'number' | 'integer' }>; value: number; onChange: (v: number) => void }) {
  const styles = useStyles();
  const [draft, setDraft, revert] = useDraft(String(value));
  const step = def.type === 'integer' ? 1 : (def.step ?? (def.min !== undefined && def.max !== undefined ? niceStep(def.max - def.min) : 0.01));
  const clamp = (v: number) => {
    let x = def.type === 'integer' ? Math.round(v) : v;
    if (def.min !== undefined) x = Math.max(def.min, x);
    if (def.max !== undefined) x = Math.min(def.max, x);
    return x;
  };
  const commit = () => {
    const v = Number(draft.trim());
    if (draft.trim() === '' || !Number.isFinite(v)) return revert();
    const c = clamp(v);
    setDraft(String(c));
    if (c !== value) onChange(c);
  };
  const bounded = def.min !== undefined && def.max !== undefined;
  return (
    <div className={styles.line}>
      {bounded && (
        <Slider
          className={styles.slider}
          size="small"
          min={def.min}
          max={def.max}
          step={step}
          value={value}
          onChange={(_e, d) => onChange(clamp(d.value))}
          aria-label={def.key}
          data-testid={`param-${def.key}-slider`}
        />
      )}
      <Input
        className={bounded ? styles.num : styles.grow}
        size="small"
        value={draft}
        onChange={(_e, d) => setDraft(d.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') revert();
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const c = clamp(value + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1));
            setDraft(String(round(c)));
            onChange(round(c));
          }
        }}
        input={{ inputMode: 'decimal' }}
        data-testid={`param-${def.key}`}
      />
      {def.unit && <span className={styles.unit}>{def.unit}</span>}
    </div>
  );
}

const round = (v: number) => Math.round(v * 1e6) / 1e6;

/** A slider step that gives about a hundred positions over a range. */
function niceStep(range: number): number {
  const raw = range / 100;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
}

function TextControl({ multiline, maxLength, value, onChange, testId }: { multiline: boolean; maxLength?: number; value: string; onChange: (v: string) => void; testId: string }) {
  // Text goes to the preview as it is typed: titles are judged by eye.
  return multiline ? (
    <Textarea size="small" resize="vertical" value={value} maxLength={maxLength} onChange={(_e, d) => onChange(d.value)} data-testid={testId} />
  ) : (
    <Input size="small" value={value} maxLength={maxLength} onChange={(_e, d) => onChange(d.value)} data-testid={testId} />
  );
}

function ColorControl({ value, onChange, testId }: { value: string; onChange: (v: string) => void; testId: string }) {
  const styles = useStyles();
  const [draft, setDraft, revert] = useDraft(value);
  const six = toSixDigits(value);
  const alpha = value.length === 9 ? value.slice(7) : '';
  const commit = () => {
    const v = draft.trim();
    if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v)) {
      if (v !== value) onChange(v);
    } else revert();
  };
  return (
    <div className={styles.line}>
      <input type="color" className={styles.swatch} value={six} onChange={(e) => onChange(`${e.target.value}${alpha}`)} aria-label={testId} />
      <Input
        className={styles.grow}
        size="small"
        value={draft}
        onChange={(_e, d) => setDraft(d.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') revert();
        }}
        data-testid={testId}
      />
    </div>
  );
}

function toSixDigits(color: string): string {
  if (/^#[0-9a-fA-F]{3}$/.test(color)) return `#${color.slice(1).split('').map((c) => c + c).join('')}`.toLowerCase();
  return color.slice(0, 7).toLowerCase();
}

function EasingControl({ value, onChange, testId }: { value: string; onChange: (v: string) => void; testId: string }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [draft, setDraft, revert] = useDraft(value);
  const presets = ['linear', ...Object.keys(CSS_EASINGS)];
  const isPreset = presets.includes(value.trim().toLowerCase());
  const commit = () => {
    if (isEasing(draft)) {
      if (draft.trim() !== value) onChange(draft.trim());
    } else revert();
  };
  return (
    <div className={styles.line}>
      <EasingCurve easing={value} />
      <div className={styles.grow} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Dropdown
          size="small"
          className={styles.fill}
          value={isPreset ? value : t('params.customEasing')}
          selectedOptions={[isPreset ? value : 'custom']}
          onOptionSelect={(_e, d) => {
            if (d.optionValue === 'custom') {
              if (isPreset) onChange(bezierText(value));
            } else if (d.optionValue) onChange(d.optionValue);
          }}
          data-testid={`${testId}-preset`}
        >
          {presets.map((p) => (
            <Option key={p} value={p}>
              {p}
            </Option>
          ))}
          <Option value="custom">{t('params.customEasing')}</Option>
        </Dropdown>
        {!isPreset && (
          <Input
            size="small"
            value={draft}
            className={isEasing(draft) ? undefined : styles.bad}
            onChange={(_e, d) => setDraft(d.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit();
              else if (e.key === 'Escape') revert();
            }}
            data-testid={testId}
          />
        )}
      </div>
    </div>
  );
}

/** A preset as cubic-bezier text, to start editing from. */
function bezierText(easing: string): string {
  const p = CSS_EASINGS[easing as keyof typeof CSS_EASINGS] ?? [0, 0, 1, 1];
  return `cubic-bezier(${p.join(', ')})`;
}

/** The easing drawn over its time, with room for overshoot. */
function EasingCurve({ easing }: { easing: string }) {
  const styles = useStyles();
  const path = useMemo(() => {
    let f: (u: number) => number;
    try {
      f = parseEasing(easing);
    } catch {
      return '';
    }
    const pts: string[] = [];
    for (let i = 0; i <= 32; i++) {
      const u = i / 32;
      const y = Math.max(-0.6, Math.min(1.6, f(u)));
      pts.push(`${(4 + u * 40).toFixed(1)},${(40 - y * 28).toFixed(1)}`);
    }
    return `M${pts.join(' L')}`;
  }, [easing]);
  return (
    <svg width="48" height="52" viewBox="0 -4 48 56" className={styles.curve} aria-hidden>
      <rect x="4" y="12" width="40" height="28" fill="none" stroke="currentColor" strokeOpacity="0.2" />
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

function FormatSection({ format, onFormat }: { format: PieceFormat; onFormat: ParamPanelProps['onFormat'] }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [w, setW, revertW] = useDraft(String(format.width));
  const [h, setH, revertH] = useDraft(String(format.height));
  const [d, setD, revertD] = useDraft(String(format.durationInFrames));
  const fps = parseFps(format.fps);
  const seconds = (format.durationInFrames * fps[1]) / fps[0];
  const size = (text: string, revert: () => void, key: 'width' | 'height') => {
    const v = Number(text);
    if (!Number.isInteger(v) || v < 16 || v > 8192 || v % 2 !== 0) return revert();
    if (v !== format[key]) onFormat({ [key]: v });
  };
  const duration = () => {
    const v = Number(d);
    if (!Number.isInteger(v) || v < 1 || v > 1_000_000) return revertD();
    if (v !== format.durationInFrames) onFormat({ durationInFrames: v });
  };
  const key = (commit: () => void, revert: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') commit();
    else if (e.key === 'Escape') revert();
  };
  return (
    <div className={styles.group} data-testid="param-format">
      <span className={styles.groupTitle}>{t('params.format')}</span>
      <div className={styles.formatGrid}>
        <div className={styles.row}>
          <Caption1>{t('params.width')}</Caption1>
          <Input size="small" value={w} onChange={(_e, x) => setW(x.value)} onBlur={() => size(w, revertW, 'width')} onKeyDown={key(() => size(w, revertW, 'width'), revertW)} data-testid="format-width" />
        </div>
        <div className={styles.row}>
          <Caption1>{t('params.height')}</Caption1>
          <Input size="small" value={h} onChange={(_e, x) => setH(x.value)} onBlur={() => size(h, revertH, 'height')} onKeyDown={key(() => size(h, revertH, 'height'), revertH)} data-testid="format-height" />
        </div>
        <div className={styles.row}>
          <Caption1>{t('params.fps')}</Caption1>
          <Dropdown size="small" className={styles.fill} value={format.fps} selectedOptions={[format.fps]} onOptionSelect={(_e, x) => x.optionValue && x.optionValue !== format.fps && onFormat({ fps: x.optionValue })} data-testid="format-fps">
            {(FPS_PRESETS.includes(format.fps) ? FPS_PRESETS : [...FPS_PRESETS, format.fps]).map((f) => (
              <Option key={f} value={f}>
                {f}
              </Option>
            ))}
          </Dropdown>
        </div>
        <div className={styles.row}>
          <Caption1>{t('params.duration', { s: seconds.toFixed(2) })}</Caption1>
          <Input size="small" value={d} onChange={(_e, x) => setD(x.value)} onBlur={duration} onKeyDown={key(duration, revertD)} contentAfter={<span className={styles.unit}>f</span>} data-testid="format-duration" />
        </div>
      </div>
    </div>
  );
}

/** The panel's styles, for sections kept in their own files. */
export const useParamStyles = useStyles;
