import { describe, expect, it } from 'vitest';
import { MARKER_CELLS, markerBits, markerCellWidth, readMarker } from '../src/shared/template-bridge.js';

/** A marker row as the runtime lays it out: cells of whole pixels from the left, black after them. */
function row(width: number, draw: number): Uint8Array {
  const out = new Uint8Array(width * 4);
  const cw = markerCellWidth(width);
  const bits = markerBits(draw);
  for (let x = 0; x < width; x++) {
    const cell = Math.floor(x / cw);
    const v = cell < MARKER_CELLS && bits[cell] ? 255 : 0;
    out.set([v, v, v, 255], x * 4);
  }
  return out;
}

describe('marker row', () => {
  it('reads back every draw count at the smallest, odd and large widths', () => {
    for (const width of [16, 18, 34, 640, 1080, 3840, 8192]) {
      for (let draw = 0; draw < 256; draw++) expect(readMarker(row(width, draw), width)).toBe(draw);
    }
  });

  it('counts wrap at 256', () => {
    expect(markerBits(256)).toEqual(markerBits(0));
    expect(markerBits(257)).toEqual(markerBits(1));
  });

  it('is not fooled by a row that is no marker', () => {
    const width = 640;
    expect(readMarker(new Uint8Array(width * 4), width)).toBeNull(); // all black
    expect(readMarker(new Uint8Array(width * 4).fill(255), width)).toBeNull(); // all white
    // One cell read wrong (the pixel the reader samples flipped): the check catches it.
    const noisy = row(width, 77);
    const cw = markerCellWidth(width);
    const at = (3 * cw + Math.floor(cw / 2)) * 4;
    noisy.fill(noisy[at + 1]! > 127 ? 0 : 255, at, at + 3);
    expect(readMarker(noisy, width)).toBeNull();
  });
});
