import { clean } from './text.ts';

export type Kind = 'text' | 'media' | 'event';
export type DateOrder = 'DMY' | 'MDY';

export interface Message {
  /** Phone-local time, YYYY-MM-DDTHH:MM:SS. */
  ts: string;
  sender: string | null;
  text: string;
  kind: Kind;
}

const DATE = String.raw`(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})\.?`;
const AMPM = String.raw`(?:\s?([ap]\.?\s?m\.?|לפנה.{1,2}צ|אחה.{1,2}צ))?`;
const TIME = String.raw`(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?${AMPM}`;
// iPhone: [26/12/2026, 14:03:22] Dana: hi        Android: 26/12/2026, 14:03 - Dana: hi
const IPHONE = new RegExp(`^\\[${DATE},? ${TIME}\\] ?(.*)$`, 'i');
const ANDROID = new RegExp(`^${DATE},? ${TIME} - (.*)$`, 'i');

const MEDIA = [
  /<(?:attached|מצורף)[^:>]*: ?[^>]+>$/i,
  /\.\w{2,5} \((?:file attached|הקובץ מצורף)\)/i,
  /^<(?:media omitted|המדיה לא נכללה|המדיה הושמטה)>$/i,
  /(?:image|video|video note|audio|sticker|gif|document|contact card) omitted$/i,
];
const EDITED = /\s*<(?:this message was edited|הודעה זו נערכה)>$/i;

interface Raw {
  a: string;
  b: string;
  c: string;
  h: number;
  m: number;
  s: number;
  body: string;
  line: string;
  more: string[];
}

function header(line: string): Raw | null {
  const x = clean(line);
  const m = IPHONE.exec(x) ?? ANDROID.exec(x);
  if (!m) return null;
  let h = Number(m[4]);
  const half = m[7]?.toLowerCase();
  if (half) {
    const pm = half.startsWith('p') || half.startsWith('אחה');
    h = (h % 12) + (pm ? 12 : 0);
  }
  if (h > 23 || Number(m[5]) > 59) return null;
  return {
    a: m[1]!, b: m[2]!, c: m[3]!,
    h, m: Number(m[5]), s: Number(m[6] ?? 0),
    body: m[8]!, line, more: [],
  };
}

const pad = (n: number | string, w = 2) => String(n).padStart(w, '0');

function stamp(r: Raw, order: DateOrder): string | null {
  let y: string, mo: string, d: string;
  if (r.a.length === 4) [y, mo, d] = [r.a, r.b, r.c];
  else if (order === 'DMY') [d, mo, y] = [r.a, r.b, r.c];
  else [mo, d, y] = [r.a, r.b, r.c];
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
  const year = y.length <= 2 ? 2000 + Number(y) : Number(y);
  return `${pad(year, 4)}-${pad(mo)}-${pad(d)}T${pad(r.h)}:${pad(r.m)}:${pad(r.s)}`;
}

/** 05/06 could be either order, so use the whole file: impossible months first, then time order. */
export function detectOrder(rows: Raw[], fallback: DateOrder): DateOrder {
  for (const r of rows) {
    if (r.a.length === 4) return fallback;
    if (Number(r.a) > 12) return 'DMY';
    if (Number(r.b) > 12) return 'MDY';
  }
  const backwards = (order: DateOrder) => {
    let n = 0;
    let prev = '';
    for (const r of rows) {
      const t = stamp(r, order) ?? '';
      if (t < prev) n++;
      prev = t;
    }
    return n;
  };
  const dmy = backwards('DMY');
  const mdy = backwards('MDY');
  return dmy === mdy ? fallback : dmy < mdy ? 'DMY' : 'MDY';
}

function toMessage(r: Raw, ts: string): Message {
  const at = r.body.indexOf(': ');
  // iPhone writes empty bodies as "Name:" with nothing after it.
  const split = at > 0 ? at : r.body.endsWith(':') ? r.body.length - 1 : -1;
  const candidate = split > 0 ? r.body.slice(0, split).trim() : '';
  // An Android notice such as: Dana changed the subject to "Trip: June"
  const sender = candidate && !/["“”]/.test(candidate) ? candidate : null;
  const first = sender ? r.body.slice(split + 1).trimStart() : r.body;
  let text = [first, ...r.more.map(clean)].join('\n').trim();

  // WhatsApp marks its own words (not the sender's) with a left-to-right mark.
  const mark = r.line.indexOf(': \u200e');
  const byWhatsApp = sender !== null && mark >= 0 && clean(r.line.slice(mark + 2)).trim() === first.trim();

  const isMedia = MEDIA.some((re) => re.test(text)) || (byWhatsApp && /הושמט/.test(text));
  if (!isMedia) text = text.replace(EDITED, '');
  const kind: Kind = sender === null ? 'event' : isMedia ? 'media' : byWhatsApp ? 'event' : 'text';
  return { ts, sender, text, kind };
}

/** Parse the text of one exported chat. Throws when it does not look like a WhatsApp export. */
export function parseChat(content: string, fallback: DateOrder = 'DMY'): Message[] {
  const rows: Raw[] = [];
  for (const line of content.split(/\r?\n/)) {
    const h = header(line);
    if (h) rows.push(h);
    else rows.at(-1)?.more.push(line);
  }
  if (rows.length === 0) throw new Error('No WhatsApp messages found. Is this a chat export?');
  const order = detectOrder(rows, fallback);
  const out: Message[] = [];
  for (const r of rows) {
    const ts = stamp(r, order);
    if (ts) out.push(toMessage(r, ts));
  }
  if (out.length === 0) throw new Error('The dates in this export could not be read.');
  return out;
}

/** "WhatsApp Chat - Dana.zip" (iPhone) and "WhatsApp Chat with Dana.txt" (Android) both give "Dana". */
export function chatNameFromFile(file: string): string {
  const base = clean(file).normalize('NFC').replace(/\.(zip|txt)$/i, '').trim();
  const m = /^.*?whatsapp.*?(?: - | with | עם )(.+)$/i.exec(base);
  return (m?.[1] ?? base).trim();
}
