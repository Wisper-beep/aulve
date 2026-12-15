import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() } }));
const { TEMPLATE_CSP, templateResponse } = await import('../src/main/templates/protocol.js');

let base: string;
let deps: Parameters<typeof templateResponse>[1];

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 协议 '));
  const piece = join(base, 'templates', 'intro');
  await mkdir(join(piece, 'fonts'), { recursive: true });
  await writeFile(join(piece, 'index.html'), '<!doctype html><p>hi</p>');
  await writeFile(join(piece, 'main.js'), 'console.log(1)');
  await writeFile(join(piece, 'fonts', '字体 a.woff2'), 'font');
  await writeFile(join(base, 'secret.txt'), 'secret');
  await writeFile(join(base, 'clip.mp4'), Buffer.alloc(100, 7));
  deps = {
    runtime: '/* runtime */',
    pieceDir: (id) => (id === 'intro' ? piece : undefined),
    mediaFile: (id) => (id === 'm1' ? join(base, 'clip.mp4') : undefined),
  };
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}) => templateResponse(new Request(url, { headers }), deps);

describe('template protocol', () => {
  it("serves the piece's files, pages with a policy without network", async () => {
    const page = await get('aulve-template://intro/');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<p>hi</p>');
    expect(page.headers.get('content-security-policy')).toBe(TEMPLATE_CSP);
    expect(TEMPLATE_CSP).not.toMatch(/https?:|\*/);
    expect(page.headers.get('access-control-allow-origin')).toBe('*');
    expect(page.headers.get('cache-control')).toBe('no-store');

    const js = await get('aulve-template://intro/main.js');
    expect(js.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(js.headers.get('content-security-policy')).toBeNull();
    const font = await get(`aulve-template://intro/fonts/${encodeURIComponent('字体 a.woff2')}`);
    expect(font.status).toBe(200);
    expect(font.headers.get('content-type')).toBe('font/woff2');
  });

  it('serves nothing outside the folder', async () => {
    for (const path of ['..%2F..%2Fsecret.txt', '%2E%2E/%2E%2E/secret.txt', 'fonts/..%2F..%2F..%2Fsecret.txt', `..%5C..%5Csecret.txt`]) {
      const r = await get(`aulve-template://intro/${path}`);
      expect([403, 404], path).toContain(r.status);
      if (r.status === 200) expect(await r.text()).not.toBe('secret');
    }
    expect((await get('aulve-template://intro/missing.js')).status).toBe(404);
    expect((await get('aulve-template://intro/fonts')).status).toBe(404); // a folder
    expect((await get('aulve-template://other/index.html')).status).toBe(404);
    expect((await get('aulve-template://intro/__aulve/other')).status).toBe(404);
  });

  it('serves the runtime, media by id with ranges, and the render host page', async () => {
    const rt = await get('aulve-template://intro/__aulve/runtime.js');
    expect(await rt.text()).toBe('/* runtime */');

    const media = await get('aulve-template://intro/__aulve/media/m1', { range: 'bytes=10-19' });
    expect(media.status).toBe(206);
    expect(media.headers.get('content-range')).toBe('bytes 10-19/100');
    expect((await media.arrayBuffer()).byteLength).toBe(10);
    expect((await get('aulve-template://intro/__aulve/media/m9')).status).toBe(404);

    const host = await get('aulve-template://intro/__aulve/render-host.html?w=1080&h=1920&entry=index.html&q=job%3D1');
    const html = await host.text();
    expect(html).toContain('width:1080px;height:1921px');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('src="/index.html?job=1"');
    // Its script comes before the iframe (the page's "ready" is not missed); scripts only from itself.
    expect(html.indexOf('render-host.js')).toBeLessThan(html.indexOf('<iframe'));
    expect(host.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(html).toContain('background:#000');
    expect(await (await get('aulve-template://intro/__aulve/render-host.html?w=8&h=8&alpha=1')).text()).toContain('background:transparent');
    const script = await (await get('aulve-template://intro/__aulve/render-host.js')).text();
    expect(script).toContain('__aulveHost');
    expect((await get('aulve-template://intro/__aulve/render-host.html?w=0&h=10')).status).toBe(400);
    expect((await get('aulve-template://intro/__aulve/render-host.html?w=10&h=10&entry=../x.html')).status).toBe(400);
  });
});
