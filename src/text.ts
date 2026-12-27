/** Invisible direction marks WhatsApp puts around names, numbers and attachments. */
const MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const HEBREW_POINTS = /[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7]/g;

/** Remove direction marks and turn special spaces into plain ones. */
export function clean(s: string): string {
  return s.replace(MARKS, '').replace(/[\u00a0\u202f]/g, ' ');
}

/** Form used for matching and search: case, niqqud and direction marks do not matter. */
export function norm(s: string): string {
  return clean(s)
    .normalize('NFKC')
    .replace(HEBREW_POINTS, '')
    .replace(/[\u2010-\u2015]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Letters and digits only. File names lose emoji and punctuation that contact names keep. */
export function looseKey(s: string): string {
  const n = norm(s);
  return n.replace(/[^\p{L}\p{N}]+/gu, '') || n;
}

/** Local wall-clock time as YYYY-MM-DDTHH:MM:SS. Exports carry no time zone, so none is implied. */
export function localIso(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

export function daysAgo(days: number, now = new Date()): string {
  return localIso(new Date(now.getTime() - days * 86_400_000));
}
