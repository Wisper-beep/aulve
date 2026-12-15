/**
 * The sounds of a piece in its parameter panel (docs/01-DESIGN.md section 9.4): sounds from the
 * project's media (audio files, videos with sound), each placed on the piece's timeline with its
 * part of the media, volume and fades, and the loudness the mix is brought to. Saved in params.json
 * under "audio", where an agent can set them too; mixed in when the piece is rendered.
 */
import { Button, Caption1, Dropdown, Input, Option, Switch, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Delete16Regular, Speaker216Regular, SpeakerMute16Regular } from '@fluentui/react-icons';
import { type AudioTrack, DEFAULT_LOUDNESS_TARGET, MAX_AUDIO_TRACKS, type PieceAudio, type PieceFormat, parseFps } from '@aulve/core';
import { useEffect, useState } from 'react';
import type { MediaItem } from '../../../shared/api';
import { useI18n } from '../i18n';
import { NumberControl, useParamStyles } from './ParamPanel';

const useStyles = makeStyles({
  track: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalXS,
    padding: tokens.spacingVerticalS,
    borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    minWidth: 0,
  },
  muted: { opacity: 0.6 },
  head: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  two: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: tokens.spacingHorizontalS, minWidth: 0 },
  label: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
});

const EMPTY: PieceAudio = { tracks: [], loudness: { normalize: true, target: DEFAULT_LOUDNESS_TARGET } };

export interface AudioSectionProps {
  audio: PieceAudio | undefined;
  format: PieceFormat;
  media: MediaItem[];
  onAudio: (audio: PieceAudio) => void;
}

const mediaName = (m: MediaItem) => `${m.ref.id} · ${m.ref.label ?? m.absPath.split(/[\\/]/).pop()}`;

export function AudioSection({ audio = EMPTY, format, media, onAudio }: AudioSectionProps) {
  const styles = useStyles();
  const p = useParamStyles();
  const { t } = useI18n();
  const withSound = media.filter((m) => m.status === 'ok' && m.summary?.hasAudio);
  const fps = parseFps(format.fps);
  const setTrack = (i: number, patch: Partial<AudioTrack>) => onAudio({ ...audio, tracks: audio.tracks.map((tr, k) => (k === i ? { ...tr, ...patch } : tr)) });
  const clearTo = (i: number) =>
    onAudio({
      ...audio,
      tracks: audio.tracks.map((tr, k) => {
        if (k !== i) return tr;
        const { to: _to, ...rest } = tr;
        return rest;
      }),
    });
  const add = (id: string) =>
    onAudio({ ...audio, tracks: [...audio.tracks, { media: id, at: 0, from: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, muted: false }] });

  return (
    <div className={p.group} data-testid="audio-section">
      <span className={p.groupTitle}>{t('audio.title')}</span>
      {audio.tracks.length === 0 && <Caption1 className={p.hint}>{withSound.length ? t('audio.empty') : t('audio.noMedia')}</Caption1>}
      {audio.tracks.map((tr, i) => {
        const known = media.find((m) => m.ref.id === tr.media);
        const seconds = known?.summary?.duration ? known.summary.duration[0] / known.summary.duration[1] : null;
        return (
          <div key={i} className={mergeClasses(styles.track, tr.muted && styles.muted)} data-testid={`audio-track-${i}`} data-media={tr.media}>
            <div className={styles.head}>
              <Dropdown
                size="small"
                className={p.grow}
                value={known ? mediaName(known) : t('audio.missing', { id: tr.media })}
                selectedOptions={[tr.media]}
                onOptionSelect={(_e, d) => d.optionValue && setTrack(i, { media: d.optionValue })}
                data-testid={`audio-${i}-media`}
              >
                {withSound.map((m) => (
                  <Option key={m.ref.id} value={m.ref.id} text={mediaName(m)}>
                    {mediaName(m)}
                  </Option>
                ))}
              </Dropdown>
              <Tooltip content={tr.muted ? t('audio.unmute') : t('audio.mute')} relationship="label">
                <Button size="small" appearance="subtle" icon={tr.muted ? <SpeakerMute16Regular /> : <Speaker216Regular />} onClick={() => setTrack(i, { muted: !tr.muted })} data-testid={`audio-${i}-mute`} />
              </Tooltip>
              <Tooltip content={t('audio.remove')} relationship="label">
                <Button size="small" appearance="subtle" icon={<Delete16Regular />} onClick={() => onAudio({ ...audio, tracks: audio.tracks.filter((_x, k) => k !== i) })} data-testid={`audio-${i}-remove`} />
              </Tooltip>
            </div>
            {!known && <Caption1 className={p.bad}>{t('audio.missingHint')}</Caption1>}
            <span className={styles.label}>{t('audio.at')}</span>
            <NumberControl
              def={{ type: 'integer', key: `audio-${i}-at`, default: 0, min: 0, max: Math.max(0, format.durationInFrames - 1), unit: t('audio.frames') }}
              value={tr.at}
              onChange={(v) => setTrack(i, { at: v })}
            />
            <Caption1 className={p.hint}>{t('audio.atHint', { seconds: ((tr.at * fps[1]) / fps[0]).toFixed(2) })}</Caption1>
            <div className={styles.two}>
              <div>
                <span className={styles.label}>{t('audio.from')}</span>
                <NumberControl def={{ type: 'number', key: `audio-${i}-from`, default: 0, min: 0, unit: t('audio.seconds') }} value={tr.from} onChange={(v) => setTrack(i, { from: v })} />
              </div>
              <div>
                <span className={styles.label}>{t('audio.to')}</span>
                <OptionalSeconds value={tr.to} after={tr.from} placeholder={seconds !== null ? t('audio.toEndAt', { seconds: seconds.toFixed(2) }) : t('audio.toEnd')} onChange={(v) => (v === undefined ? clearTo(i) : setTrack(i, { to: v }))} testId={`audio-${i}-to`} />
              </div>
            </div>
            <span className={styles.label}>{t('audio.gain')}</span>
            <NumberControl def={{ type: 'number', key: `audio-${i}-gain`, default: 0, min: -30, max: 12, step: 0.5, unit: 'dB' }} value={tr.gainDb} onChange={(v) => setTrack(i, { gainDb: v })} />
            <div className={styles.two}>
              <div>
                <span className={styles.label}>{t('audio.fadeIn')}</span>
                <NumberControl def={{ type: 'number', key: `audio-${i}-fade-in`, default: 0, min: 0, max: 60, unit: t('audio.seconds') }} value={tr.fadeIn} onChange={(v) => setTrack(i, { fadeIn: v })} />
              </div>
              <div>
                <span className={styles.label}>{t('audio.fadeOut')}</span>
                <NumberControl def={{ type: 'number', key: `audio-${i}-fade-out`, default: 0, min: 0, max: 60, unit: t('audio.seconds') }} value={tr.fadeOut} onChange={(v) => setTrack(i, { fadeOut: v })} />
              </div>
            </div>
          </div>
        );
      })}
      {withSound.length > 0 && audio.tracks.length < MAX_AUDIO_TRACKS && (
        <Dropdown size="small" className={p.fill} placeholder={t('audio.add')} value="" selectedOptions={[]} onOptionSelect={(_e, d) => d.optionValue && add(d.optionValue)} data-testid="audio-add">
          {withSound.map((m) => (
            <Option key={m.ref.id} value={m.ref.id} text={mediaName(m)}>
              {mediaName(m)}
            </Option>
          ))}
        </Dropdown>
      )}
      {audio.tracks.length > 0 && (
        <>
          <Switch
            checked={audio.loudness.normalize}
            onChange={(_e, d) => onAudio({ ...audio, loudness: { ...audio.loudness, normalize: d.checked } })}
            label={t('audio.loudness')}
            data-testid="audio-normalize"
          />
          {audio.loudness.normalize ? (
            <>
              <NumberControl
                def={{ type: 'number', key: 'audio-target', default: DEFAULT_LOUDNESS_TARGET, min: -24, max: -9, step: 0.5, unit: 'LUFS' }}
                value={audio.loudness.target}
                onChange={(v) => onAudio({ ...audio, loudness: { ...audio.loudness, target: v } })}
              />
              <Caption1 className={p.hint}>{t('audio.loudnessHint')}</Caption1>
            </>
          ) : (
            <Caption1 className={p.hint}>{t('audio.loudnessOff')}</Caption1>
          )}
        </>
      )}
    </div>
  );
}

/** Seconds, or empty for "to the end"; applied on Enter or when the field loses focus. */
function OptionalSeconds({ value, after, placeholder, onChange, testId }: { value: number | undefined; after: number; placeholder: string; onChange: (v: number | undefined) => void; testId: string }) {
  const p = useParamStyles();
  const { t } = useI18n();
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  useEffect(() => setDraft(value === undefined ? '' : String(value)), [value]);
  const commit = () => {
    const text = draft.trim();
    if (text === '') return value !== undefined && onChange(undefined);
    const v = Number(text);
    if (!Number.isFinite(v) || v <= after) return setDraft(value === undefined ? '' : String(value));
    if (v !== value) onChange(v);
  };
  return (
    <div className={p.line}>
      <Input
        className={p.grow}
        size="small"
        value={draft}
        placeholder={placeholder}
        onChange={(_e, d) => setDraft(d.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') setDraft(value === undefined ? '' : String(value));
        }}
        input={{ inputMode: 'decimal' }}
        data-testid={testId}
      />
      <span className={p.unit}>{t('audio.seconds')}</span>
    </div>
  );
}
