/** Helpers shared by the project file stores (annotations, briefs, ...). */
import { readFile } from 'node:fs/promises';
import { AulveError } from '@aulve/core';
import type { z } from 'zod';

const locks = new Map<string, Promise<unknown>>();

/** Run `work` after every earlier write to the same project has finished. */
export function withProjectLock<T>(projectDir: string, work: () => Promise<T>): Promise<T> {
  const prev = locks.get(projectDir) ?? Promise.resolve();
  const next = prev.then(work, work);
  const settled = next.catch(() => undefined);
  locks.set(projectDir, settled);
  void settled.then(() => {
    if (locks.get(projectDir) === settled) locks.delete(projectDir);
  });
  return next;
}

export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

export function invalid(code: string, error: z.ZodError, hint?: string): AulveError {
  return new AulveError(code, describeIssues(error), hint);
}

export async function readFileOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Parse JSON written by people or other tools (a UTF-8 BOM is allowed). */
export function parseJsonText(text: string, file: string, code: string): unknown {
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    throw new AulveError(code, `${file} is not valid JSON: ${(e as Error).message}`, 'Fix or remove the file; Aulve will not overwrite it.');
  }
}
