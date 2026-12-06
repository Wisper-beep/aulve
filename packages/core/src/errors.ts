/**
 * Error shape shared by every Aulve tool: a stable machine-readable code,
 * a human-readable message and a hint that says how to fix the input.
 */
export interface AulveErrorInfo {
  code: string;
  message: string;
  hint?: string;
}

export class AulveError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = 'AulveError';
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }

  toJSON(): AulveErrorInfo {
    return this.hint === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, hint: this.hint };
  }
}

export function isAulveError(value: unknown): value is AulveError {
  return value instanceof AulveError;
}
