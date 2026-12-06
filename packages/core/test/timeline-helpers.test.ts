import { describe, expect, it } from 'vitest';
import { createTimeline, frameAtSeconds, frameMidSeconds, frameSeconds, frameShownAt } from '../src/index.js';

describe('float time helpers', () => {
  const ntsc = createTimeline({ kind: 'cfr', fps: [30000, 1001], frameCount: 120 });
  const vfr = createTimeline({ kind: 'pts', timebase: [1, 1000], pts: [0, 50, 100, 150, 200, 2500, 2540] });

  it('converts frames to seconds and back', () => {
    expect(frameSeconds(ntsc, 30)).toBeCloseTo(1.001, 9);
    expect(frameAtSeconds(ntsc, 1.001)).toBe(30);
    expect(frameAtSeconds(ntsc, -1)).toBe(0);
    expect(frameAtSeconds(ntsc, 999)).toBe(119);
  });

  it('puts the query point in the middle of the frame', () => {
    expect(frameMidSeconds(vfr, 4)).toBeCloseTo(1.35, 9); // 0.2 s .. 2.5 s
    expect(frameMidSeconds(vfr, 6)).toBeCloseTo(2.56, 9); // last frame: end = 2.54 + 0.04
  });

  it('returns the frame on screen at a time', () => {
    expect(frameShownAt(vfr, 2.4999)).toBe(4);
    expect(frameShownAt(vfr, 2.5)).toBe(5);
    expect(frameShownAt(vfr, 0)).toBe(0);
    expect(frameShownAt(vfr, 100)).toBe(6);
    expect(frameShownAt(ntsc, 1.0)).toBe(29); // #30 starts at 1.001 s
  });
});
