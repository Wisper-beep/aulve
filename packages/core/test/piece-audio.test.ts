import { describe, expect, it } from 'vitest';
import { ParamsFileSchema, PieceAudioSchema, TemplateManifestSchema, renderWarnings, resolvePiece } from '../src/index.js';

const manifest = TemplateManifestSchema.parse({
  schema: 'aulve.template/1',
  template: 'kinetic-title',
  name: 'Kinetic title',
  format: { width: 1080, height: 1920, fps: '30', durationInFrames: 150 },
  params: [],
});

describe('piece audio', () => {
  it('fills in each sound and the loudness defaults', () => {
    const audio = PieceAudioSchema.parse({ tracks: [{ media: 'm2' }] });
    expect(audio).toEqual({
      tracks: [{ media: 'm2', at: 0, from: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, muted: false }],
      loudness: { normalize: true, target: -14 },
    });
    expect(PieceAudioSchema.safeParse({ tracks: [{ media: 'm2', from: 3, to: 2 }] }).success).toBe(false);
    expect(PieceAudioSchema.safeParse({ tracks: [{ media: 'not an id' }] }).success).toBe(false);
    expect(PieceAudioSchema.safeParse({ loudness: { target: -3 } }).success).toBe(false);
  });

  it('resolves with the piece; a bad "audio" is reported and the piece is silent', () => {
    const none = resolvePiece(manifest, ParamsFileSchema.parse({ schema: 'aulve.params/1' }));
    expect(none.audio).toEqual({ tracks: [], loudness: { normalize: true, target: -14 } });
    const good = resolvePiece(manifest, ParamsFileSchema.parse({ schema: 'aulve.params/1', audio: { tracks: [{ media: 'm1', at: 30, gainDb: -6 }], loudness: { normalize: false } } }));
    expect(good.audio.tracks[0]).toMatchObject({ media: 'm1', at: 30, gainDb: -6 });
    expect(good.audio.loudness).toEqual({ normalize: false, target: -14 });
    expect(good.issues).toEqual([]);
    const bad = resolvePiece(manifest, ParamsFileSchema.parse({ schema: 'aulve.params/1', audio: { tracks: [{ media: 'm1', gainDb: 99 }] } }));
    expect(bad.audio.tracks).toEqual([]);
    expect(bad.issues).toHaveLength(1);
    expect(bad.issues[0]).toMatch(/^audio: tracks\.0\.gainDb .*; using no sound$/);
  });
});

describe('render warnings', () => {
  const base = { frames: 90, alpha: false, fps: [30, 1] as [number, number], sound: null, expectSound: false, frameRuns: [] };
  const sound = { integrated: -14, truePeakDb: -1.2, startOffsetMs: 0, seconds: 3, videoSeconds: 3 };

  it('reports black runs inside the file, not at its ends; empty frames only when all are', () => {
    const runs = [
      { start: 0, end: 4, frames: 5, edge: true },
      { start: 40, end: 41, frames: 2, edge: false },
    ];
    expect(renderWarnings({ ...base, frameRuns: runs }).map((w) => [w.code, w.data])).toEqual([['black-frames', { start: 40, end: 41, frames: 2 }]]);
    expect(renderWarnings({ ...base, alpha: true, frameRuns: runs })).toEqual([]);
    expect(renderWarnings({ ...base, alpha: true, frameRuns: [{ start: 0, end: 89, frames: 90, edge: true }] }).map((w) => w.code)).toEqual(['empty-frames']);
    expect(renderWarnings({ ...base, frameRuns: [{ start: 0, end: 89, frames: 90, edge: true }] })[0]!.message).toBe('Every frame is black');
  });

  it('reports the sound: missing, short of the target, too loud, off the picture, systematic sync offset', () => {
    expect(renderWarnings({ ...base, sound, expectSound: true })).toEqual([]);
    expect(renderWarnings({ ...base, expectSound: true }).map((w) => w.code)).toEqual(['no-sound']);
    const missed = { before: { integrated: -40, truePeakDb: -1 }, after: { integrated: -30, truePeakDb: -1.1 }, gainDb: 24, limited: true, reached: false };
    expect(renderWarnings({ ...base, sound, expectSound: true, normalized: missed, target: -14 }).map((w) => [w.code, w.data])).toEqual([['loudness-missed', { integrated: -30, target: -14 }]]);
    const codes = renderWarnings({ ...base, expectSound: true, sound: { ...sound, truePeakDb: 0.2, startOffsetMs: 21, seconds: 3.1 }, syncSummary: { systematicOffsetMs: 40 } }).map((w) => w.code);
    expect(codes).toEqual(['true-peak', 'sound-offset', 'sound-length', 'sync-offset']);
    // Within half a frame and a frame and a half: nothing.
    expect(renderWarnings({ ...base, sound: { ...sound, startOffsetMs: 16, seconds: 3.04, truePeakDb: -0.8 } })).toEqual([]);
  });
});
