import { describe, expect, it } from 'vitest';
import { CSS_EASINGS, cubicBezier, interpolate, isEasing, linear, parseEasing, seededRandom, spring, springProgress } from '../src/motion.js';

const U = [0.1, 0.25, 0.5, 0.75, 0.9];
const T = [0.05, 0.1, 0.3, 0.6, 1.0];

// Reference values from the engine's Python implementation (aulve_engine.analyses.fitting), so that
// the template runtime and the easing fits agree on what a curve means.
const ENGINE = {
  ease: [0.094796305716, 0.408510591355, 0.802403387585, 0.960458978349, 0.994316477485],
  'ease-in-out': [0.019722453548, 0.129161931047, 0.5, 0.870838068953, 0.980277546452],
  back: [-0.066291477334, -0.082807108828, 0.606679897224, 1.089165774813, 1.062373195166],
  under: [0.169800229593, 0.51910354737, 1.184174794341, 0.969744201259, 0.999715533458], // k 170, c 12
  critical: [0.090204010431, 0.264241117657, 0.800851726529, 0.982648734763, 0.999500600773], // k 100, c 20
  over: [0.069705205902, 0.177736576098, 0.517775355991, 0.784154106646, 0.92609592809], // k 100, c 40
};

describe('easings', () => {
  it('match the engine', () => {
    for (const name of ['ease', 'ease-in-out'] as const) {
      const f = cubicBezier(...CSS_EASINGS[name]);
      U.forEach((u, i) => expect(f(u)).toBeCloseTo(ENGINE[name][i]!, 9));
    }
    const back = cubicBezier(0.68, -0.55, 0.265, 1.55);
    U.forEach((u, i) => expect(back(u)).toBeCloseTo(ENGINE.back[i]!, 9));
  });

  it('are exact at the ends and clamp time', () => {
    const f = parseEasing('ease-out');
    expect(f(0)).toBe(0);
    expect(f(1)).toBe(1);
    expect(f(-0.5)).toBe(0);
    expect(f(2)).toBe(1);
    expect(linear(0.3)).toBe(0.3);
  });

  it('parse CSS text', () => {
    expect(parseEasing('linear')(0.4)).toBe(0.4);
    expect(parseEasing(' Ease-In-Out ')(0.5)).toBeCloseTo(0.5, 12);
    expect(parseEasing('cubic-bezier(0.68, -0.55, 0.265, 1.55)')(0.75)).toBeCloseTo(ENGINE.back[3]!, 9);
    expect(isEasing('cubic-bezier(0,0,1,1)')).toBe(true);
    expect(isEasing('cubic-bezier(1.2, 0, 0, 1)')).toBe(false); // x out of 0..1
    expect(isEasing('bounce')).toBe(false);
    expect(() => parseEasing('steps(4)')).toThrow(RangeError);
  });
});

describe('spring', () => {
  it('matches the engine in all three damping regimes', () => {
    const cases = [
      [{ stiffness: 170, damping: 12 }, ENGINE.under],
      [{ stiffness: 100, damping: 20 }, ENGINE.critical],
      [{ stiffness: 100, damping: 40 }, ENGINE.over],
    ] as const;
    for (const [config, ref] of cases) T.forEach((t, i) => expect(springProgress(t, config)).toBeCloseTo(ref[i]!, 9));
  });

  it('holds before release and settles at the target', () => {
    expect(springProgress(0)).toBe(0);
    expect(springProgress(-1)).toBe(0);
    expect(springProgress(10)).toBeCloseTo(1, 6);
    expect(spring({ frame: 5, fps: 30, delay: 10, from: 20, to: 80 })).toBe(20);
    expect(spring({ frame: 600, fps: 30, from: 20, to: 80 })).toBeCloseTo(80, 6);
    // frame 9 at 30 fps is 0.3 s after release
    expect(spring({ frame: 9, fps: 30, stiffness: 170, damping: 12 })).toBeCloseTo(ENGINE.under[2]!, 9);
  });

  it('rejects impossible springs', () => {
    expect(() => springProgress(1, { stiffness: 0 })).toThrow(RangeError);
    expect(() => spring({ frame: 1, fps: 0 })).toThrow(RangeError);
  });
});

describe('interpolate', () => {
  it('maps piecewise and clamps by default', () => {
    expect(interpolate(15, [10, 20], [0, 100])).toBe(50);
    expect(interpolate(5, [10, 20], [0, 100])).toBe(0);
    expect(interpolate(25, [10, 20], [0, 100])).toBe(100);
    expect(interpolate(25, [0, 20, 30], [0, 1, 0])).toBe(0.5);
  });

  it('eases inside each segment', () => {
    expect(interpolate(12.5, [10, 20], [0, 1], { easing: 'ease-in-out' })).toBeCloseTo(ENGINE['ease-in-out'][1]!, 9);
    expect(interpolate(15, [10, 20], [100, 200], { easing: (u) => u * u })).toBe(125);
  });

  it('extends or passes values through outside the range when asked', () => {
    expect(interpolate(30, [10, 20], [0, 100], { extrapolateRight: 'extend' })).toBe(200);
    expect(interpolate(0, [10, 20], [0, 100], { extrapolateLeft: 'extend' })).toBe(-100);
    expect(interpolate(42, [10, 20], [0, 100], { extrapolateRight: 'identity' })).toBe(42);
  });

  it('checks its ranges', () => {
    expect(() => interpolate(1, [0], [0])).toThrow(RangeError);
    expect(() => interpolate(1, [0, 1], [0, 1, 2])).toThrow(RangeError);
    expect(() => interpolate(1, [0, 0], [0, 1])).toThrow(RangeError);
  });
});

describe('seededRandom', () => {
  it('repeats for a seed and differs between seeds', () => {
    const a = seededRandom('title');
    const b = seededRandom('title');
    const c = seededRandom(7);
    const xs = Array.from({ length: 5 }, () => a());
    expect(Array.from({ length: 5 }, () => b())).toEqual(xs);
    expect(Array.from({ length: 5 }, () => c())).not.toEqual(xs);
    for (const x of xs) expect(x >= 0 && x < 1).toBe(true);
  });
});
