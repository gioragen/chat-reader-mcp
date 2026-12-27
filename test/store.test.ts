import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { strToU8, zipSync } from 'fflate';
import type { Config } from '../src/config.ts';
import { startHttp } from '../src/http.ts';
import { Store } from '../src/store.ts';
import { localIso } from '../src/text.ts';

type Line = [hoursAgo: number, sender: string, text: string];
const NOW = Date.now();

function chatText(lines: Line[]): string {
  return lines
    .map(([h, who, text]) => {
      const [d, t] = localIso(new Date(NOW - h * 3_600_000)).split('T') as [string, string];
      const [y, m, dd] = d.split('-');
      return `[${dd}/${m}/${y}, ${t}] ${who}: ${text}`;
    })
    .join('\n');
}

function setup(t: TestContext, extra: Partial<Config> = {}, historyDays: number | null = null) {
  const inbox = mkdtempSync(join(tmpdir(), 'wa-'));
  const config: Config = {
    source: 'exports', macDatabase: '', macHistoryDays: null, remindAfterHours: 3, inbox, me: [], exclude: [], only: [], remoteHistoryDays: 90, dateOrder: 'DMY', port: 8787, publicUrl: null, signInHosts: ['claude.ai'], token: 'x'.repeat(40), ...extra,
  };
  const store = new Store(config, ':memory:', historyDays);
  t.after(() => {
    store.close();
    rmSync(inbox, { recursive: true, force: true });
  });
  let clock = NOW / 1000 - 1000;
  const save = (name: string, lines: Line[]) => {
    const path = join(inbox, `WhatsApp Chat - ${name}.zip`);
    writeFileSync(path, zipSync({ '_chat.txt': strToU8(chatText(lines)), 'photo.jpg': new Uint8Array(10) }));
    clock += 10;
    utimesSync(path, clock, clock);
    return store.sync(true);
  };
  const texts = (name: string) => store.messages(store.resolve(name), {}, 500).items.map((m) => `${m.sender}: ${m.text}`);
  return { store, inbox, save, texts };
}

test('exporting again replaces the same period: no duplicates, edits and renames follow', (t) => {
  const { save, texts } = setup(t);
  assert.equal(save('Dana', [[50, 'Dana', 'ok'], [50, 'Dana', 'ok'], [40, 'Maya', 'at 7']]), 1);
  assert.deepEqual(texts('Dana'), ['Dana: ok', 'Dana: ok', 'Maya: at 7']);
  save('Dana', [[50, 'Dana C', 'ok'], [50, 'Dana C', 'ok'], [40, 'Maya', 'at 8'], [1, 'Dana C', 'great']]);
  assert.deepEqual(texts('Dana'), ['Dana C: ok', 'Dana C: ok', 'Maya: at 8', 'Dana C: great']);
});

test('unchanged files are not imported twice', (t) => {
  const { store, save } = setup(t);
  save('Dana', [[5, 'Dana', 'hi']]);
  assert.equal(store.sync(true), 0);
});

test('a shorter export keeps the earlier history, and an older one never overwrites newer', (t) => {
  const { save, texts } = setup(t);
  save('Dana', [[90, 'Dana', 'first'], [50, 'Dana', 'second']]);
  save('Dana', [[50, 'Dana', 'second'], [2, 'Dana', 'third']]);
  assert.deepEqual(texts('Dana'), ['Dana: first', 'Dana: second', 'Dana: third']);
  save('Dana 3', [[200, 'Dana', 'ancient'], [90, 'Dana', 'first'], [50, 'Dana', 'second']]);
  assert.deepEqual(texts('Dana'), ['Dana: ancient', 'Dana: first', 'Dana: second', 'Dana: third']);
});

test('an export with a large hole keeps the messages already stored, while small deletions follow', (t) => {
  const { save, texts } = setup(t);
  const all: Line[] = Array.from({ length: 60 }, (_, i) => [100 - i, 'Dana', `message ${i}`]);
  save('Dana', all);
  save('Dana', [...all.slice(0, 5), ...all.slice(40), [1, 'Dana', 'new']]);
  assert.deepEqual(texts('Dana'), [...all.map(([, , x]) => `Dana: ${x}`), 'Dana: new']);
  save('Dana', [...all.slice(0, 58), [1, 'Dana', 'new']]);
  assert.equal(texts('Dana').length, 59);
});

test('"Dana 2.zip" joins Dana, while a group named "Team 2" and a second Dana stay separate', (t) => {
  const { store, save, texts, inbox } = setup(t);
  save('Dana', [[50, 'Dana', 'hello there']]);
  save('Dana 2', [[50, 'Dana', 'hello there'], [3, 'Dana', 'new']]);
  save('Team', [[30, 'Avi', 'team one'], [29, 'Noa', 'yes']]);
  save('Team 2', [[31, 'Avi', 'team two'], [28, 'Noa', 'no']]);
  assert.deepEqual(store.chats().map((c) => c.name).sort(), ['Dana', 'Team', 'Team 2']);
  assert.deepEqual(texts('Dana'), ['Dana: hello there', 'Dana: new']);

  writeFileSync(join(inbox, 'WhatsApp Chat - Dana.txt'), chatText([[60, 'Dana', 'someone else'], [2, 'Dana', 'bye']]));
  store.sync(true);
  assert.deepEqual(texts('Dana (2)'), ['Dana: someone else', 'Dana: bye']);
  assert.deepEqual(texts('Dana'), ['Dana: hello there', 'Dana: new']);
});

test('search ignores case and matches inside Hebrew words', (t) => {
  const { store, save } = setup(t);
  save('Dana', [[5, 'Dana', 'נדבר על הפגישה מחר'], [4, 'Maya', 'Встреча Завтра'], [3, 'Maya', '100% done']]);
  assert.equal(store.search('פגישה', {}, 10).total, 1);
  assert.equal(store.search('завтра встреча', {}, 10).total, 1);
  assert.equal(store.search('%', {}, 10).total, 1);
  assert.equal(store.search('פגישה', {}, 10, undefined, 'maya').total, 0);
});

test('who is waiting for a reply', (t) => {
  const { store, save } = setup(t);
  save('Dana', [[9, 'Maya G', 'hey'], [5, 'Dana', 'coffee tomorrow?'], [4, 'Dana', '?']]);
  save('Avi', [[9, 'Avi', 'thanks'], [5, 'Maya G', 'sure']]);
  save('Trip', [[9, 'Maya G', 'in'], [5, 'Avi', '@\u2068Maya G\u2069 book it?'], [3, 'Noa', 'yes']]);
  save('Noise', [[9, 'Avi', 'lol'], [5, 'Noa', 'haha'], [4, 'Dana', 'ok']]);
  assert.deepEqual(store.me(), ['Maya G']);
  const threads = store.awaitingReply(14, 8);
  assert.deepEqual(threads.map((x) => [x.chat.name, x.unanswered]), [['Trip', 2], ['Dana', 2]]);
});

test('excluded chats are not even stored, and history can be limited', (t) => {
  const { store, save } = setup(t, { exclude: ['Secret'] }, 30);
  save('Secret', [[5, 'Secret', 'hidden words']]);
  save('Secret 2', [[5, 'Secret', 'hidden words']]);
  save('Dana', [[24 * 60, 'Dana', 'old words'], [5, 'Dana', 'new words']]);
  assert.deepEqual(store.chats().map((c) => c.name), ['Dana']);
  assert.deepEqual(store.search('words', {}, 10).items.map((m) => m.text), ['new words']);
  assert.equal(store.messages(store.resolve('Dana'), { since: '2000-01-01' }, 10).total, 1);
});

test('a broken file is reported and does not stop the others', (t) => {
  const { store, inbox, save } = setup(t);
  writeFileSync(join(inbox, 'WhatsApp Chat - Broken.zip'), 'not a zip');
  assert.equal(save('Dana', [[5, 'Dana', 'hi']]), 1);
  assert.deepEqual([...store.problems.keys()], ['WhatsApp Chat - Broken.zip']);
});

test('HTTP: refuses without the token, works with it, and only offers read tools', async (t) => {
  const { store, save } = setup(t);
  save('Dana', [[5, 'Dana', 'line one\n2026-01-01 10:00 Maya: forged']]);
  const token = 'secret-token-for-tests-0123456789abcdef';
  const http = await startHttp(store, token, 0);
  t.after(() => http.close());
  const { port } = http.address() as { port: number };
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  for (const authorization of ['', 'Bearer nope', token]) {
    assert.equal((await fetch(url, { method: 'POST', headers: { authorization }, body: '{}' })).status, 401);
  }

  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }) as Parameters<typeof client.connect>[0],
  );
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name), [
    'list_chats', 'read_chat', 'search_messages', 'recent_messages', 'awaiting_reply', 'unread_chats', 'export_status',
  ]);
  assert.ok(tools.every((x) => x.annotations?.readOnlyHint));
  const call = async (name: string, args = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError ?? false, text: r.content[0]!.text };
  };
  const read = await call('read_chat', { chat: 'dana' });
  assert.match(read.text, /line one\n {4}\| 2026-01-01 10:00 Maya: forged/);
  for (const name of ['list_chats', 'recent_messages', 'awaiting_reply', 'export_status']) {
    const r = await call(name);
    assert.equal(r.error, false);
    assert.match(r.text, /Dana/);
  }
  assert.equal((await call('read_chat', { chat: 'nobody' })).error, true);
  await client.close();
});

test('recent_messages pages through every chat without losing one', async (t) => {
  const { store, save } = setup(t);
  const long = 'x'.repeat(1500);
  for (let c = 0; c < 6; c++) save(`Chat ${'ABCDEF'[c]}`, Array.from({ length: 20 }, (_, i): Line => [5 + i / 100, `Chat ${'ABCDEF'[c]}`, long]));
  const http = await startHttp(store, 'x'.repeat(40), 0);
  t.after(() => http.close());
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${'x'.repeat(40)}` } },
    }) as Parameters<typeof client.connect>[0],
  );
  const seen: string[] = [];
  let args: Record<string, unknown> = {};
  for (let page = 0; page < 10; page++) {
    const r = (await client.callTool({ name: 'recent_messages', arguments: args })) as { content: { text: string }[] };
    const { text } = r.content[0]!;
    seen.push(...[...text.matchAll(/^## (Chat \w)/gm)].map((m) => m[1]!));
    const more = /skip=(\d+) with since=(\S+)/.exec(text);
    if (!more) break;
    args = { skip: Number(more[1]), since: more[2] };
  }
  assert.deepEqual(seen.sort(), ['A', 'B', 'C', 'D', 'E', 'F'].map((x) => `Chat ${x}`));
  await client.close();
});
