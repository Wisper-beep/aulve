/**
 * End-to-end: draw annotations on the picture, edit them in the inspector, use
 * the timeline lane, delete and undo; checked against the annotation file the
 * app writes. Needs `npm run build` and uv.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Annotation } from '@aulve/core';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;

/** The annotation file of m1 as the app wrote it. */
async function fileAnnotations(): Promise<Annotation[]> {
  try {
    const raw = JSON.parse(await readFile(join(session.projectDir, 'annotations', 'm1.annotations.json'), 'utf8'));
    return raw.annotations as Annotation[];
  } catch {
    return [];
  }
}

async function annotation(id: string, ok: (a: Annotation) => boolean, what: string): Promise<Annotation> {
  const list = await waitFor(what, fileAnnotations, (l) => {
    const a = l.find((x) => x.id === id);
    return a !== undefined && ok(a);
  });
  return list.find((x) => x.id === id) as Annotation;
}

const near = (a: number | undefined, b: number, tol = 0.012) => a !== undefined && Math.abs(a - b) <= tol;

/** Drag across the picture; coordinates are fractions of the picture. */
async function dragOnPicture(points: Array<[number, number]>): Promise<void> {
  const box = (await page.getByTestId('annotation-layer').boundingBox())!;
  const at = ([x, y]: [number, number]) => [box.x + x * box.width, box.y + y * box.height] as const;
  const [x0, y0] = at(points[0]!);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (const p of points.slice(1)) {
    const [x, y] = at(p);
    await page.mouse.move(x, y, { steps: 6 });
  }
  await page.mouse.up();
}

const visibleCount = async () => Number(await page.getByTestId('annotation-layer').getAttribute('data-visible'));

describe.skipIf(!canRunE2e)('annotation e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('标注 项目', ['cfr30.webm']);
    page = session.page;
    h = helpers(page);
    await h.selectMedia('m1');
  });

  afterAll(async () => {
    await session?.close();
  });

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await captureFailure(page, task.name);
  });

  it('draws a region and edits note, focus tags and intent in the inspector', async () => {
    await h.gotoFrame(15);
    await h.press('r');
    expect(await page.getByTestId('annotation-layer').getAttribute('data-tool')).toBe('region');
    await dragOnPicture([
      [0.25, 0.25],
      [0.75, 0.5],
    ]);
    const a = await annotation('a-0001', () => true, 'region written');
    expect(a).toMatchObject({ kind: 'region', at: '00s15f', media: 'm1', created_by: 'human' });
    expect(near(a.geometry?.x, 0.25) && near(a.geometry?.y, 0.25) && near(a.geometry?.w, 0.5) && near(a.geometry?.h, 0.25)).toBe(true);

    // Focus went to the note field: type, then Esc finishes and saves.
    await h.noteFocused();
    await page.keyboard.type('要这个推镜头的手感，配色不要');
    await h.press('Escape');
    await annotation('a-0001', (x) => x.text === '要这个推镜头的手感，配色不要', 'note saved');

    await page.getByTestId('tag-camera').click();
    await page.getByTestId('tag-easing').click();
    await page.getByTestId('mark-keep').click();
    await annotation('a-0001', (x) => x.mark === 'keep' && x.tags.join() === 'camera,easing', 'tags and mark saved');
    await h.focusBody();
    await page.mouse.move(1, 1); // no hover highlight in the screenshot
    await waitFor('inspector shows keep, camera, easing', () => page.locator('[data-testid^="mark-"][aria-pressed="true"], [data-testid^="tag-"][aria-pressed="true"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')).join()), (v) => v === 'mark-keep,tag-camera,tag-easing');
    await page.waitForTimeout(400); // let the buttons' colour transitions finish
    await page.screenshot({ path: join(outDir, 'annotation-region.png') });

    // Shown only on its frame.
    expect(await visibleCount()).toBe(1);
    await h.press('ArrowRight');
    await h.expectFrame(16);
    expect(await visibleCount()).toBe(0);
    await h.press('ArrowLeft');
    await h.expectFrame(15);
    expect(await visibleCount()).toBe(1);
  });

  it('gives shapes drawn inside the selection the selection as their time', async () => {
    await h.gotoFrame(30);
    await h.press('i');
    await h.press('Shift+ArrowRight', 3);
    await h.press('o');
    await waitFor('selection', () => page.getByTestId('timeline').getAttribute('data-selection'), (v) => v === '30-60');
    await h.press('Shift+ArrowLeft');
    await h.press('ArrowLeft', 5);
    await h.expectFrame(45);

    await h.press('p');
    const box = (await page.getByTestId('annotation-layer').boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    const point = await annotation('a-0002', () => true, 'point written');
    expect(point).toMatchObject({ kind: 'point', at: '01s00f..02s00f' });
    expect(near(point.geometry?.x, 0.5) && near(point.geometry?.y, 0.5)).toBe(true);
    await h.noteFocused();
    await h.press('Escape'); // leave the note field

    await h.press('a');
    await dragOnPicture([
      [0.1, 0.8],
      [0.4, 0.6],
    ]);
    const arrow = await annotation('a-0003', () => true, 'arrow written');
    expect(arrow.kind).toBe('path');
    expect(arrow.geometry?.points).toHaveLength(2);
    expect(near(arrow.geometry?.points?.[1]?.[0], 0.4)).toBe(true);
    await h.noteFocused();
    await h.press('Escape');

    await h.press('d');
    await dragOnPicture([
      [0.6, 0.2],
      [0.7, 0.3],
      [0.8, 0.2],
      [0.9, 0.35],
    ]);
    const stroke = await annotation('a-0004', () => true, 'stroke written');
    expect(stroke.kind).toBe('stroke');
    expect(stroke.geometry?.points?.length).toBeGreaterThanOrEqual(4);
    expect(stroke.at).toBe('01s00f..02s00f');
    await h.noteFocused();
    await h.press('Escape'); // note field
    await h.press('Escape'); // pen -> select tool
    expect(await page.getByTestId('annotation-layer').getAttribute('data-tool')).toBe('select');

    await waitFor('three shapes shown', visibleCount, (n) => n === 3);
    await page.screenshot({ path: join(outDir, 'annotation-shapes.png') });
    await h.gotoFrame(61);
    expect(await visibleCount()).toBe(0);
  });

  it('moves and resizes a region with the select tool', async () => {
    await h.gotoFrame(15);
    await h.press('v');
    const before = (await fileAnnotations()).find((a) => a.id === 'a-0001')!.geometry!;
    await dragOnPicture([
      [0.5, 0.375],
      [0.6, 0.475],
    ]);
    const moved = await annotation('a-0001', (a) => !near(a.geometry?.x, before.x!, 0.001), 'region moved');
    expect(near(moved.geometry?.x, before.x! + 0.1) && near(moved.geometry?.y, before.y! + 0.1) && near(moved.geometry?.w, before.w!, 0.001)).toBe(true);

    // Drag the bottom-right handle out to (0.95, 0.9), once the selected region shows its handles.
    await waitFor('resize handles', () => page.locator('[data-ann-id="a-0001"][data-handle]').count(), (n) => n === 4);
    const g = moved.geometry!;
    await dragOnPicture([
      [g.x! + g.w!, g.y! + g.h!],
      [0.95, 0.9],
    ]);
    const resized = await annotation('a-0001', (a) => !near(a.geometry?.w, g.w!, 0.001), 'region resized');
    expect(near(resized.geometry?.x, g.x!) && near(resized.geometry!.x! + resized.geometry!.w!, 0.95) && near(resized.geometry!.y! + resized.geometry!.h!, 0.9)).toBe(true);
  });

  it('annotates the selection and the current frame from the keyboard', async () => {
    await h.focusBody();
    await h.gotoFrame(45); // inside the 30-60 selection
    await h.press('m');
    const range = await annotation('a-0005', () => true, 'range written');
    expect(range).toMatchObject({ kind: 'range', at: '01s00f..02s00f' });
    expect(range.geometry).toBeUndefined();
    await h.noteFocused();
    await h.press('Escape'); // leave the note field
    await h.press('Escape'); // deselect the annotation
    await h.press('Escape'); // clear the selection
    await waitFor('selection cleared', () => page.getByTestId('timeline').getAttribute('data-selection'), (v) => v === '');
    await h.gotoFrame(70);
    await h.press('c');
    const note = await annotation('a-0006', () => true, 'note written');
    expect(note).toMatchObject({ kind: 'comment', at: '02s10f' });
    await h.noteFocused();
    await page.keyboard.type('这里节奏太快');
    await h.press('Escape');
    await annotation('a-0006', (a) => a.text === '这里节奏太快', 'note text saved');
    expect(await page.getByTestId('timeline').getAttribute('data-annotations')).toBe('6');
  });

  it('selects from the timeline lane, deletes and undoes', async () => {
    await h.focusBody();
    await h.press('Escape'); // deselect
    await waitFor('nothing selected', () => page.getByTestId('ann-editor').count(), (n) => n === 0);
    await h.gotoFrame(0);
    // Click the diamond of a-0006 (frame 70) in the lane under the ruler.
    const timeline = page.getByTestId('timeline');
    const box = (await timeline.boundingBox())!;
    const scale = Number(await timeline.getAttribute('data-scale'));
    const scroll = Number(await timeline.getAttribute('data-scroll'));
    const xOf = (frame: number) => box.x + ((frame + 0.5) / 30 - scroll) * scale;
    await page.mouse.click(xOf(70), box.y + 24 + 7);
    await waitFor('lane selection', () => page.getByTestId('ann-editor').getAttribute('data-id'), (v) => v === 'a-0006');
    await h.expectFrame(70); // selecting an annotation outside the current frame jumps to it
    // Selecting (unlike creating) leaves the keyboard on the shortcuts, not in the note field.
    await page.waitForTimeout(300);
    expect(await page.evaluate('document.activeElement && document.activeElement.getAttribute("data-testid")')).not.toBe('ann-text');

    await h.focusBody();
    await h.press('Delete');
    await waitFor('deleted from file', fileAnnotations, (l) => !l.some((a) => a.id === 'a-0006'));
    await page.getByTestId('notice-action').click();
    const restored = await annotation('a-0006', () => true, 'restored');
    expect(restored.text).toBe('这里节奏太快');
    await waitFor('row back', () => page.getByTestId('ann-row-a-0006').count(), (n) => n === 1);
  });

  it('lists every annotation through the API in file order', async () => {
    const list = await session.api((api) => api.annotations.list('m1'));
    expect(list.ok).toBe(true);
    if (list.ok) expect(list.value.map((a) => a.id)).toEqual(['a-0001', 'a-0002', 'a-0003', 'a-0004', 'a-0005', 'a-0006']);
  });
});
