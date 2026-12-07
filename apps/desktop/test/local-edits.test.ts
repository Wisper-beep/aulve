import { describe, expect, it } from 'vitest';
import { LocalEdits } from '../src/renderer/src/local-edits.js';

interface Item {
  id: string;
  tags: string[];
}

const item = (id: string, ...tags: string[]): Item => ({ id, tags });

describe('local edits against reloads from disk', () => {
  it('keeps an edit when a list read before it arrives late (the lost-tag race)', () => {
    const edits = new LocalEdits();
    const disk = [item('a-0001')];
    // Saving the note made the window reload; that read happened before the next edit.
    const since = edits.reloadStarted();
    // The person adds a tag: shown at once, written, and the reply arrives.
    let local = [item('a-0001', 'camera')];
    const n = edits.begin('a-0001');
    edits.end('a-0001');
    expect(edits.isLatest('a-0001', n)).toBe(true);
    // Now the old read arrives: it must not take the tag away again.
    local = edits.merge(local, disk, since);
    expect(local).toEqual([item('a-0001', 'camera')]);
  });

  it('keeps an edit whose write has not landed yet', () => {
    const edits = new LocalEdits();
    edits.begin('a-0001');
    const since = edits.reloadStarted(); // starts while the write is in flight
    expect(edits.merge([item('a-0001', 'camera')], [item('a-0001')], since)).toEqual([item('a-0001', 'camera')]);
  });

  it('takes the file again once a reload starts after the last reply', () => {
    const edits = new LocalEdits();
    edits.begin('a-0001');
    edits.end('a-0001');
    const since = edits.reloadStarted();
    // Someone else changed the file afterwards (an agent, another editor).
    expect(edits.merge([item('a-0001', 'camera')], [item('a-0001', 'camera', 'color')], since)).toEqual([item('a-0001', 'camera', 'color')]);
  });

  it('restores the file after a failed edit', () => {
    const edits = new LocalEdits();
    edits.begin('a-0001');
    edits.end('a-0001'); // the write was refused; the window reloads right after
    const since = edits.reloadStarted();
    expect(edits.merge([item('a-0001', 'broken')], [item('a-0001')], since)).toEqual([item('a-0001')]);
  });

  it('only shields the item being edited, and follows the file for added and removed items', () => {
    const edits = new LocalEdits();
    const since = edits.reloadStarted();
    edits.begin('a-0001');
    const local = [item('a-0001', 'camera'), item('a-0002', 'old'), item('a-0003')];
    const loaded = [item('a-0001'), item('a-0002', 'new'), item('a-0004')];
    expect(edits.merge(local, loaded, since)).toEqual([item('a-0001', 'camera'), item('a-0002', 'new'), item('a-0004')]);
  });

  it('lets only the reply to the newest edit replace the local copy', () => {
    const edits = new LocalEdits();
    const first = edits.begin('a-0001');
    const second = edits.begin('a-0001');
    edits.end('a-0001');
    expect(edits.isLatest('a-0001', first)).toBe(false);
    expect(edits.isLatest('a-0001', second)).toBe(true);
  });
});
