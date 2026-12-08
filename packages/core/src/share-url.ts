/**
 * Finds the web link in text copied from an app's "share" or "copy link" button.
 *
 * Apps wrap the link in other text, for example a Douyin share:
 *   "8.02 05/14 kQx:/ a@b.cd :1pm 周末去海边拍了一段延时… # AI  https://v.douyin.com/Ab3dEfGh12k/ 复制此链接，打开Dou音搜索，直接观看视频！"
 * Bilibili, Kuaishou, Xiaohongshu, TikTok and others do the same, sometimes with full-width
 * punctuation right after the link and sometimes without "https://".
 */

/** Characters a URL may contain (RFC 3986). Anything else, CJK text included, ends the link. */
const URL_CHAR = "[A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%]";
const WITH_SCHEME = new RegExp(`https?://${URL_CHAR}+`, 'gi');
/** `host.tld/path` without a scheme; not preceded by a word character, `@`, `.`, `/` or `:` (so not part of an e-mail address or of another scheme's link). */
const WITHOUT_SCHEME = new RegExp(`(?<![A-Za-z0-9@./:\\-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.)+[A-Za-z]{2,}/${URL_CHAR}*`, 'g');

/** Punctuation that usually belongs to the surrounding sentence when it ends a link. */
const TRAILING = new Set(['.', ',', ';', ':', '!', '?', "'", '"', '*']);

function count(text: string, ch: string): number {
  let n = 0;
  for (const c of text) if (c === ch) n++;
  return n;
}

function trimTail(link: string): string {
  let out = link;
  for (;;) {
    const last = out.at(-1);
    if (last === undefined) return out;
    if (TRAILING.has(last)) out = out.slice(0, -1);
    else if (last === ')' && count(out, '(') < count(out, ')')) out = out.slice(0, -1);
    else if (last === ']' && count(out, '[') < count(out, ']')) out = out.slice(0, -1);
    else return out;
  }
}

function usable(link: string): string | null {
  try {
    const parsed = new URL(link);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname ? link : null;
  } catch {
    return null;
  }
}

/**
 * The first web link in `text`, cleaned of the punctuation around it; `https://` is added when the
 * text has `host.tld/path` without a scheme. Null when there is none.
 */
export function findShareUrl(text: string): string | null {
  for (const m of text.matchAll(WITH_SCHEME)) {
    const link = usable(trimTail(m[0]));
    if (link) return link;
  }
  for (const m of text.matchAll(WITHOUT_SCHEME)) {
    const link = usable(`https://${trimTail(m[0])}`);
    if (link) return link;
  }
  return null;
}
