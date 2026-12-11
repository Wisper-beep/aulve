import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BriefSchema, type TimelineSpec } from '@aulve/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenProject } from '../src/shared/api.js';
import { analysisResourceFile, describeResult, listAnalysisResults, loadResultImage, pinAnalysis, readResultByFile, refStatus } from '../src/main/analysis/catalog.js';
import { loadAnalysisResult } from '../src/main/analysis/results.js';
import { createBrief, getBrief, markBriefSent, updateBrief } from '../src/main/project/brief-store.js';
import { createProject, writeManifest } from '../src/main/project/project-store.js';

let base: string;
let project: OpenProject;
const options = { timeline: async () => ({ kind: 'cfr', fps: [30, 1], frameCount: 300 }) as TimelineSpec };
let stamp = 1_800_000_000;

/** A result file as the engine writes it; each later file is newer. */
async function writeResult(name: string, data: Record<string, unknown>, media = 'm1', fingerprint = 'fp1'): Promise<string> {
  const dir = join(project.dir, 'analysis', media, fingerprint);
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, JSON.stringify({ schema: 'x', fingerprint, ...data }));
  stamp += 10;
  await utimes(file, stamp, stamp);
  return `analysis/${media}/${fingerprint}/${name}`;
}

const SCAN = {
  kindVersion: 1,
  params: {},
  summary: { frames: 300, shots: 3, cuts: 2, dissolves: 0, fades: 0, flashes: 1, motionPeaks: 2 },
  cuts: [
    { frame: 60, at: '02s00f' },
    { frame: 200, at: '06s20f' },
  ],
  transitions: [],
  flashes: [{ start: 90, end: 90, at: '03s00f' }],
  markers: { cut1: 60, cut2: 200, flash1: 90, shot1: 0, shot2: 60, shot3: 200 },
};
const SYNC = {
  kindVersion: 1,
  params: {},
  summary: { measured: 3, flagged: 1, worst: '06s20f', maxAbsOffsetFrames: 5, systematicOffsetMs: null },
  events: [
    { name: 'cut1', frame: 60, at: '02s00f', flagged: false, sound: { offsetFrames: 0 } },
    { name: 'flash1', frame: 90, at: '03s00f', flagged: false, sound: { offsetFrames: 1 } },
    { name: 'cut2', frame: 200, at: '06s20f', flagged: true, sound: { offsetFrames: 5 } },
  ],
  markers: {},
};
const SHEET = {
  kindVersion: 1,
  params: { start: 30, end: 120, view: 'sheet' },
  summary: { view: 'sheet', range: '01s00f..04s00f', frames: 8, images: 1 },
  range: { start: 30, end: 120, at: '01s00f..04s00f' },
  files: { sheet1: 'frames-0123456789.sheet1.jpg' },
};

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 分析目录 '));
  const created = await createProject(join(base, 'p'));
  const manifest = { ...created.manifest, media: [{ id: 'm1', path: 'media/a.webm', fingerprint: 'fp1' }, { id: 'm2', path: 'media/b.webm', fingerprint: 'fp2' }] };
  await writeManifest(created.dir, manifest);
  project = { ...created, manifest };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('analysis catalog', () => {
  it('lists the newest result of each request with a one-line summary', async () => {
    await writeResult('probe.json', { summary: {} });
    await writeResult('timeline.json', {});
    await writeResult('count.v1.json', { summary: { n: 1 } }); // a test kind: not shown
    await writeResult('scan.v1.json', SCAN);
    await writeResult('sync.v1.audio3.scan1.json', SYNC);
    await writeResult('frames-0123456789.v1.scan1.json', SHEET);
    await writeFile(join(project.dir, 'analysis/m1/fp1/frames-0123456789.sheet1.jpg'), 'jpeg bytes');
    await writeResult('scan.v1.json', SCAN, 'm1', 'old-fp'); // an earlier file of the media: not current

    const list = await listAnalysisResults(project, 'm1');
    expect(list.map((r) => r.file)).toEqual(['analysis/m1/fp1/frames-0123456789.v1.scan1.json', 'analysis/m1/fp1/sync.v1.audio3.scan1.json', 'analysis/m1/fp1/scan.v1.json']);
    const [sheet, sync, scan] = list;
    expect(scan).toMatchObject({ kind: 'scan', stem: 'scan', version: 1, uri: 'aulve://analysis/m1/fp1/scan.v1.json', range: null, line: '3 shots, 2 cuts, 1 flash, 2 motion peaks' });
    expect(sync!.line).toBe('3 picture events measured against their sounds; 1 out of sync (worst 06s20f, up to 5 frames)');
    expect(sheet).toMatchObject({ kind: 'frames', stem: 'frames-0123456789', range: { start: 30, end: 120, at: '01s00f..04s00f' }, images: { sheet1: 'analysis/m1/fp1/frames-0123456789.sheet1.jpg' } });
    expect(sheet!.line).toBe('contact sheet of 01s00f..04s00f: 8 frames in 1 image');

    // A new version of a request is a new file; the newest is current, the older one stays.
    await writeResult('scan.v2.json', { ...SCAN, kindVersion: 2, summary: { ...SCAN.summary, cuts: 3 } });
    const again = await listAnalysisResults(project, 'm1');
    expect(again.filter((r) => r.kind === 'scan').map((r) => r.file)).toEqual(['analysis/m1/fp1/scan.v2.json']);
    expect(((await loadAnalysisResult(project, 'm1', 'scan'))?.summary as { cuts: number }).cuts).toBe(3);
    expect(await readResultByFile(project, 'analysis/m1/fp1/scan.v1.json')).toMatchObject({ kindVersion: 1 });
    expect(await listAnalysisResults(project, 'm2')).toEqual([]);
  });

  it('scopes summaries to the frames a brief is about', () => {
    const scope = { media: 'm1', start: 150, end: 299, at: '05s00f..09s29f' };
    expect(describeResult('scan', SCAN, scope)).toBe('in m1@05s00f..09s29f: 1 cut, 0 transitions, 0 flashes (@cut2 06s20f); whole media: 3 shots, 2 cuts, 1 flash, 2 motion peaks');
    expect(describeResult('sync', SYNC, scope)).toMatch(/^in m1@05s00f\.\.09s29f: 1 event, 1 out of sync \(@cut2 06s20f \+5f\); whole media: /);
    const style = {
      summary: { shots: 4, averageShotS: 2.5, medianShotS: 2, cutsPerMinute: 18, pace: 'faster', hardCuts: 2, dissolves: 1, fades: 0, bpm: 120, cutsOnBeatShare: 0.5, chanceShare: 0.2 },
      shots: [
        { start: 0, lengthS: 4 },
        { start: 120, lengthS: 3 },
        { start: 210, lengthS: 2 },
        { start: 270, lengthS: 1 },
      ],
    };
    expect(describeResult('style', style)).toBe('edit style: 4 shots, average 2.5 s (median 2 s), 18 cuts a minute, pace faster; 2 hard cuts, 1 dissolve; 120 BPM, 50% of cuts on a beat (chance 20%)');
    expect(describeResult('style', style, scope)).toMatch(/^in m1@05s00f\.\.09s29f: 2 shots starting, average 1\.5 s; whole media: edit style: 4 shots/);
    expect(describeResult('style', { summary: { shots: 1, hardCuts: 0 } })).toContain('cuts not measured against a beat');
  });

  it('pins results with their SHA-256 and refuses files that are not results of the project', async () => {
    const file = await writeResult('scan.v1.json', SCAN);
    const [ref] = await pinAnalysis(project, [file, file]);
    const bytes = await readFile(join(project.dir, file));
    expect(ref).toMatchObject({ kind: 'scan', media: 'm1', stem: 'scan', file, uri: 'aulve://analysis/m1/fp1/scan.v1.json', fingerprint: 'fp1', version: 1, images: [] });
    expect(ref!.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await refStatus(project, ref!)).toBe('ok');

    const code = async (files: string[]) => pinAnalysis(project, files).then(() => 'resolved', (e: { code?: string }) => e.code);
    expect(await code(['analysis/m1/fp1/audio.v1.json'])).toBe('E_ANALYSIS_NOT_FOUND');
    expect(await code(['analysis/m1/../m1/fp1/scan.v1.json'])).toBe('E_ANALYSIS_NOT_FOUND');
    expect(await code(['aulve.json'])).toBe('E_ANALYSIS_NOT_FOUND');
    expect(await code(['analysis/m9/fp1/scan.v1.json'])).toBe('E_ANALYSIS_NOT_FOUND');
    await writeResult('scan.v1.json', SCAN, 'm1', 'old-fp');
    expect(await code(['analysis/m1/old-fp/scan.v1.json'])).toBe('E_ANALYSIS_STALE');

    expect(() => analysisResourceFile(project, 'm1', 'fp1', '../aulve.json')).toThrow(/No analysis file/);
    expect(() => analysisResourceFile(project, 'm9', 'fp1', 'scan.v1.json')).toThrow(/No analysis file/);
    expect(analysisResourceFile(project, 'm1', 'fp1', 'scan.v1.json')).toBe(join(project.dir, 'analysis', 'm1', 'fp1', 'scan.v1.json'));
  });

  it('serves the images a result names, and nothing else', async () => {
    const file = await writeResult('frames-0123456789.v1.scan1.json', { ...SHEET, files: { sheet1: 'frames-0123456789.sheet1.jpg', escape: '../../../aulve.json' } });
    await writeFile(join(project.dir, 'analysis/m1/fp1/frames-0123456789.sheet1.jpg'), 'jpeg bytes');
    expect(await loadResultImage(project, file, 'sheet1')).toBe(`data:image/jpeg;base64,${Buffer.from('jpeg bytes').toString('base64')}`);
    expect(await loadResultImage(project, file, 'escape')).toBeNull();
    expect(await loadResultImage(project, file, 'nope')).toBeNull();
    expect(await loadResultImage(project, 'aulve.json', 'sheet1')).toBeNull();
  });
});

describe('analysis in briefs', () => {
  it('attaches the results picked, pins them again when the draft is sent, and keeps them after', async () => {
    const scanV1 = await writeResult('scan.v1.json', SCAN);
    const sync = await writeResult('sync.v1.audio3.scan1.json', SYNC);
    const draft = await createBrief(project, { title: 't', goal: 'replicate', sources: [{ media: 'm1', range: '05s00f..09s29f' }], analysis: [scanV1, sync] }, options);
    expect(draft.analysis.map((a) => a.file)).toEqual([scanV1, sync]);
    expect(draft.analysis[0]!.summary).toMatch(/^in m1@05s00f\.\.09s29f: 1 cut/);

    // Analysed again before sending: the brief goes out with the current version.
    const scanV2 = await writeResult('scan.v2.json', { ...SCAN, kindVersion: 2 });
    const sent = await markBriefSent(project, draft.id, options);
    expect(sent.analysis.map((a) => a.file)).toEqual([scanV2, sync]);
    expect(sent.analysis[0]!.version).toBe(2);

    // After sending, a newer analysis does not change what the brief refers to; the files stay.
    await writeResult('scan.v3.json', { ...SCAN, kindVersion: 3 });
    const later = await getBrief(project, draft.id);
    expect(later.analysis.map((a) => a.file)).toEqual([scanV2, sync]);
    expect(await refStatus(project, later.analysis[0]!)).toBe('ok');
    await writeFile(join(project.dir, scanV2), '{"changed": true}');
    expect(await refStatus(project, later.analysis[0]!)).toBe('changed');
    await rm(join(project.dir, scanV2));
    expect(await refStatus(project, later.analysis[0]!)).toBe('missing');

    // Edited: the person picks again; an empty pick list removes them.
    const edited = await updateBrief(project, draft.id, { analysis: [sync] }, options);
    expect(edited.analysis.map((a) => a.kind)).toEqual(['sync']);
    expect((await updateBrief(project, draft.id, { analysis: [] }, options)).analysis).toEqual([]);
  });

  it('drops results that are gone when a draft is sent', async () => {
    const scan = await writeResult('scan.v1.json', SCAN);
    const draft = await createBrief(project, { title: 't', goal: 'analyze', sources: [{ media: 'm1', range: '1s' }], analysis: [scan] }, options);
    await rm(join(project.dir, scan));
    expect((await markBriefSent(project, draft.id, options)).analysis).toEqual([]);
  });

  it('reads older brief files with the placeholder object as no analysis', () => {
    const brief = BriefSchema.parse({ schema: 'aulve.brief/1', id: 'b-0001', title: 't', goal: 'analyze', status: 'draft', analysis: {}, created_at: '2026-01-01T00:00:00.000Z' });
    expect(brief.analysis).toEqual([]);
  });
});
