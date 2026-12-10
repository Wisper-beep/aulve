/**
 * Redaction for logs and test exports (docs/01-DESIGN.md section 12): no token, password, key or
 * cookie is written, the home folder becomes `~` (it carries the user name), e-mail addresses are
 * replaced, and long strings are cut in logs. Plain Node.
 */

export interface RedactOptions {
  /** Exact values never to write (the MCP token). Values shorter than 8 characters are ignored. */
  secrets?: readonly string[];
  /** The home folder, written as `~`. */
  home?: string;
  /** Strings longer than this are cut (logs); unset: kept whole (exported files). */
  maxString?: number;
}

export const REDACTED = '[redacted]';

/** Keys whose values are never written (by their last word: `apiKey`, `access_token`; not `tokens`, a count). */
const SENSITIVE_KEY = /(^|[-_.])(token|access_token|refresh_token|id_token|auth_token|secret|client_secret|password|passwd|authorization|cookie|set_cookie|api_key|apikey|bearer|credential|credentials|session_id|signature|private_key)$/;
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
}
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const QUERY_SECRET = /([?&](?:access_?token|token|key|api_?key|secret|sig|signature|password|auth)=)[^&\s"']+/gi;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The ways a folder can appear in text: as is, with the other slash, and JSON-escaped. */
function homeForms(home: string): string[] {
  const forms = new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\'), home.replace(/\\/g, '\\\\')]);
  return [...forms].filter((f) => f.length >= 3).sort((a, b) => b.length - a.length);
}

export function redactText(text: string, o: RedactOptions = {}): string {
  let s = text;
  for (const secret of o.secrets ?? []) if (secret && secret.length >= 8) s = s.split(secret).join(REDACTED);
  s = s.replace(BEARER, `$1 ${REDACTED}`).replace(QUERY_SECRET, `$1${REDACTED}`);
  if (o.home) {
    for (const form of homeForms(o.home)) {
      // Windows paths are case-insensitive; the folder must end there (C:\Users\Ann, not C:\Users\Anna).
      s = s.replace(new RegExp(`${escapeRe(form)}(?=$|[\\\\/"'\\s:;,)\\]}])`, process.platform === 'win32' || /^[A-Za-z]:/.test(form) ? 'gi' : 'g'), '~');
    }
  }
  s = s.replace(EMAIL, '[email]');
  if (o.maxString !== undefined && s.length > o.maxString) s = `${s.slice(0, o.maxString)}…(+${s.length - o.maxString} chars)`;
  return s;
}

/** A copy of `value` with sensitive keys emptied and every string redacted. */
export function redactValue(value: unknown, o: RedactOptions = {}, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value, o);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 32) return '[too deep]';
  if (Array.isArray(value)) return value.map((v) => redactValue(v, o, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = isSensitiveKey(k) ? REDACTED : redactValue(v, o, depth + 1);
  return out;
}
