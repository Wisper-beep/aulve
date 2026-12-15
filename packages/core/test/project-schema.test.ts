import { describe, expect, it } from 'vitest';
import { PROJECT_SCHEMA_ID, ProjectManifestSchema, newProjectManifest, projectManifestJsonSchema, renderBackendOf } from '../src/index.js';

describe('project manifest', () => {
  it('creates a valid manifest with defaults', () => {
    const m = newProjectManifest('  我的项目 demo ', { now: new Date('2026-12-05T10:00:00Z'), appVersion: '0.0.1' });
    expect(m).toEqual({
      schema: PROJECT_SCHEMA_ID,
      name: '我的项目 demo',
      created_at: '2026-12-05T10:00:00.000Z',
      aulve_version: '0.0.1',
      media: [],
      render: { backend: 'capture' },
      references: [],
    });
  });

  it('keeps unknown fields written by newer versions', () => {
    const parsed = ProjectManifestSchema.parse({
      schema: PROJECT_SCHEMA_ID,
      name: 'x',
      created_at: '2026-12-05T10:00:00Z',
      future_field: { a: 1 },
      media: [{ id: 'm1', path: 'media/a.mp4', future: true }],
    });
    expect(parsed).toMatchObject({ future_field: { a: 1 }, media: [{ id: 'm1', future: true }] });
    expect(parsed.render.backend).toBe('capture');
  });

  it('reads the pre-M3 placeholder backend as capture', () => {
    expect(renderBackendOf({ render: { backend: 'remotion' } })).toBe('capture');
    expect(renderBackendOf({ render: { backend: 'capture' } })).toBe('capture');
    expect(renderBackendOf({ render: { backend: 'blender' } })).toBeNull();
  });

  it('rejects a manifest from another schema version', () => {
    expect(ProjectManifestSchema.safeParse({ schema: 'aulve.project/2', name: 'x', created_at: '2026-12-05T10:00:00Z' }).success).toBe(false);
  });

  it('exports a JSON Schema', () => {
    const schema = projectManifestJsonSchema() as { type: string; required: string[] };
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(expect.arrayContaining(['schema', 'name', 'created_at']));
  });
});
