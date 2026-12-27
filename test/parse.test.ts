import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatNameFromFile, parseChat } from '../src/parse.ts';

const L = '\u200e';

test('iPhone: notices, multi-line text, media and edits', () => {
  const m = parseChat(
    [
      `[24/12/2026, 09:00:00] Dana: ${L}Messages and calls are end-to-end encrypted.`,
      '[24/12/2026, 09:01:05] Dana: Hi\nsecond line\n\nfourth: line',
      `${L}[24/12/2026, 09:02:00] Maya: ${L}image omitted`,
      `${L}[24/12/2026, 09:03:00] Maya: Look at this ${L}<attached: 00000012-PHOTO-2026-12-24.jpg>`,
      `[24/12/2026, 09:04:00] Dana: see you at 8 ${L}<This message was edited>`,
    ].join('\r\n'),
  );
  assert.deepEqual(m.map((x) => x.kind), ['event', 'text', 'media', 'media', 'text']);
  assert.equal(m[1]!.text, 'Hi\nsecond line\n\nfourth: line');
  assert.equal(m[1]!.ts, '2026-12-24T09:01:05');
  assert.equal(m[4]!.text, 'see you at 8');
});

test('US dates with a 12-hour clock and narrow spaces', () => {
  const m = parseChat('[12/9/26, 12:05:00\u202fAM] Dana: a\n[12/26/26, 2:03:22\u202fPM] Dana: b');
  assert.deepEqual(m.map((x) => x.ts), ['2026-12-09T00:05:00', '2026-12-26T14:03:22']);
});

test('Android: no seconds, notices without a sender', () => {
  const m = parseChat(
    '26/12/2026, 14:03 - Dana created group "Trip: June"\n26/12/2026, 14:04 - Dana: hello\n26/12/2026, 14:05 - Dana: <Media omitted>',
  );
  assert.deepEqual(m.map((x) => [x.sender, x.kind]), [[null, 'event'], ['Dana', 'text'], ['Dana', 'media']]);
});

test('Hebrew export with dots and direction marks', () => {
  const m = parseChat('\u200f[26.12.2026, 14:03:22] \u202bדנה כהן\u202c: מתי נפגשים?\n[26.12.2026, 14:04:00] דנה כהן: \u200eהתמונה הושמטה');
  assert.equal(m[0]!.sender, 'דנה כהן');
  assert.equal(m[0]!.text, 'מתי נפגשים?');
  assert.equal(m[1]!.kind, 'media');
});

test('ambiguous dates: time order decides, then the fallback', () => {
  // Read as D/M these run backwards (5 Nov, then 6 Oct); as M/D they run forwards.
  assert.equal(parseChat('[5/11/26, 10:00:00] A: x\n[6/10/26, 10:00:00] A: y')[0]!.ts.slice(0, 10), '2026-05-11');
  assert.equal(parseChat('[5/6/26, 10:00:00] A: x')[0]!.ts.slice(0, 10), '2026-06-05');
  assert.equal(parseChat('[5/6/26, 10:00:00] A: x', 'MDY')[0]!.ts.slice(0, 10), '2026-05-06');
});

test('a phone number as sender', () => {
  const m = parseChat('[26/12/2026, 14:03:22] \u202a+972\u00a050\u2011123\u20114567\u202c: hi');
  assert.equal(m[0]!.sender, '+972 50\u2011123\u20114567');
});

test('something that is not an export is refused', () => {
  assert.throws(() => parseChat('shopping list\nmilk'), /No WhatsApp messages/);
});

test('chat names from file names', () => {
  assert.equal(chatNameFromFile('WhatsApp Chat - Dana Cohen.zip'), 'Dana Cohen');
  assert.equal(chatNameFromFile('WhatsApp Chat with Trip - June.txt'), 'Trip - June');
  assert.equal(chatNameFromFile('WhatsApp Chat - דנה.zip'), 'דנה');
  assert.equal(chatNameFromFile('Dana.txt'), 'Dana');
});
