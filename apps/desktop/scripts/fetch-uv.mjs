#!/usr/bin/env node
/**
 * Download the uv binary that ships inside the app (resources/bin), verify its
 * SHA-256 against the release's published checksum, and add uv's license.
 *
 *   node scripts/fetch-uv.mjs [--platform win32|darwin|linux] [--arch x64|arm64] [--version 0.9.28]
 *
 * uv is dual-licensed MIT / Apache-2.0: https://github.com/astral-sh/uv
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_UV_VERSION = '0.9.28';

const TARGETS = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};

const { values } = parseArgs({
  options: {
    platform: { type: 'string', default: process.platform },
    arch: { type: 'string', default: process.arch },
    version: { type: 'string', default: process.env.AULVE_UV_VERSION ?? DEFAULT_UV_VERSION },
  },
});

const target = TARGETS[`${values.platform}-${values.arch}`];
if (!target) {
  console.error(`fetch-uv: unsupported platform ${values.platform}-${values.arch}`);
  process.exit(1);
}

const isWindows = values.platform === 'win32';
const archive = `uv-${target}.${isWindows ? 'zip' : 'tar.gz'}`;
const base = `https://github.com/astral-sh/uv/releases/download/${values.version}`;
const binDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'bin');
const exe = isWindows ? 'uv.exe' : 'uv';

async function download(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function findFile(dir, name) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      const found = findFile(full, name);
      if (found) return found;
    } else if (entry === name) {
      return full;
    }
  }
  return undefined;
}

console.log(`fetch-uv: uv ${values.version} for ${target}`);
const [data, checksumText, licenseMit, licenseApache] = await Promise.all([
  download(`${base}/${archive}`),
  download(`${base}/${archive}.sha256`).then((b) => b.toString('utf8')),
  download(`https://raw.githubusercontent.com/astral-sh/uv/${values.version}/LICENSE-MIT`),
  download(`https://raw.githubusercontent.com/astral-sh/uv/${values.version}/LICENSE-APACHE`),
]);

const expected = checksumText.trim().split(/\s+/)[0]?.toLowerCase();
const actual = createHash('sha256').update(data).digest('hex');
if (!expected || expected !== actual) {
  console.error(`fetch-uv: checksum mismatch for ${archive}\n  expected ${expected}\n  actual   ${actual}`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'aulve-uv-'));
try {
  const archivePath = join(work, archive);
  writeFileSync(archivePath, data);
  // bsdtar (Windows 10+, macOS) reads zip and tar.gz; GNU tar on Linux reads tar.gz.
  // On Windows call System32's bsdtar explicitly: Git's GNU tar may come first on PATH and cannot read zip or "C:\" paths.
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', archivePath, '-C', work], { stdio: 'inherit' });
  const extracted = findFile(work, exe);
  if (!extracted) throw new Error(`${exe} not found in ${archive}`);

  rmSync(binDir, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true });
  copyFileSync(extracted, join(binDir, exe));
  if (!isWindows) chmodSync(join(binDir, exe), 0o755);
  writeFileSync(
    join(binDir, 'uv-LICENSE.txt'),
    `uv ${values.version} (https://github.com/astral-sh/uv) is dual-licensed under MIT or Apache-2.0.\n\n` +
      `===== LICENSE-MIT =====\n${licenseMit.toString('utf8')}\n===== LICENSE-APACHE =====\n${licenseApache.toString('utf8')}`,
  );
  writeFileSync(join(binDir, 'uv-version.txt'), `${values.version} ${target} sha256:${actual}\n`);
  console.log(`fetch-uv: wrote ${join(binDir, exe)} (sha256 ${actual.slice(0, 16)}...)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (!existsSync(join(binDir, exe))) process.exit(1);
