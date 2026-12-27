import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { checkAndNotify, reportPath, type Notice } from '../src/check.ts';
import type { Config } from '../src/config.ts';
import { toApple } from '../src/macapp.ts';
import { Store } from '../src/store.ts';

const ME_PHONE = '972500000001';
const HOUR = 3_600_000;

/** A made-up database with the same tables as WhatsApp for Mac. */
function setup(t: TestContext, extra: Partial<Config> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-mac-'));
  const path = join(dir, 'ChatStorage.sqlite');
  const wa = new DatabaseSync(path);
  wa.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE Z_METADATA (Z_VERSION INTEGER, Z_UUID VARCHAR);
    CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZSESSIONTYPE INTEGER, ZHIDDEN INTEGER, ZREMOVED INTEGER,
      ZPARTNERNAME VARCHAR, ZCONTACTJID VARCHAR, ZUNREADCOUNT INTEGER);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZGROUPMEMBER INTEGER, ZMEDIAITEM INTEGER,
      ZISFROMME INTEGER, ZMESSAGETYPE INTEGER, ZMESSAGEDATE TIMESTAMP, ZSORT INTEGER, ZTEXT VARCHAR);
    CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMEMBERJID VARCHAR, ZCONTACTNAME VARCHAR, ZFIRSTNAME VARCHAR);
    CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZTITLE VARCHAR, ZMETADATA BLOB);
    CREATE TABLE ZWAPROFILEPUSHNAME (ZJID VARCHAR, ZPUSHNAME VARCHAR);
    INSERT INTO Z_METADATA VALUES (1, 'first-install');
    INSERT INTO ZWACHATSESSION VALUES
      (1, 0, 0, 0, 'Dana', '97250@s.whatsapp.net', 2), (2, 0, 0, 0, 'Avi', '97251@s.whatsapp.net', 0),
      (3, 1, 0, 0, 'Trip', '1@g.us', 5), (4, 1, 0, 0, 'Noise', '2@g.us', 9), (5, 1, 0, 0, 'Work', '3@g.us', 0),
      (6, 3, 0, 0, 'A status', 'x@status', 1), (7, 5, 0, 0, 'A channel', 'x@newsletter', 1),
      (8, 0, 0, 0, 'Secret', '97259@s.whatsapp.net', 1), (9, 0, 0, 0, 'Dana', '97252@s.whatsapp.net', -1);
    INSERT INTO ZWAGROUPMEMBER VALUES
      (1, 3, '${ME_PHONE}@s.whatsapp.net', NULL, NULL), (2, 4, '${ME_PHONE}@s.whatsapp.net', NULL, NULL),
      (3, 5, '${ME_PHONE}@s.whatsapp.net', NULL, NULL), (4, 3, '777@lid', NULL, NULL), (5, 4, '888@lid', NULL, 'Noa');
    INSERT INTO ZWAPROFILEPUSHNAME VALUES ('777@lid', 'Yossi');
  `);
  const insert = wa.prepare('INSERT INTO ZWAMESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const media = wa.prepare('INSERT INTO ZWAMEDIAITEM VALUES (?, ?, ?)');
  let id = 0;
  const now = Date.now();
  const say = (chat: number, hoursAgo: number, text: string | null, o: { mine?: boolean; member?: number; type?: number; title?: string; meta?: string } = {}) => {
    id++;
    const item = o.title !== undefined || o.meta !== undefined ? id : null;
    if (item) media.run(item, o.title ?? null, o.meta === undefined ? null : Buffer.from(o.meta));
    insert.run(id, chat, o.member ?? null, item, o.mine ? 1 : 0, o.type ?? 0, toApple(new Date(now - hoursAgo * HOUR)), id, text);
    return id;
  };
  const config: Config = {
    source: 'mac', macDatabase: path, macHistoryDays: null, remindAfterHours: 3, inbox: dir, me: [], exclude: ['Secret'], only: [],
    remoteHistoryDays: 90, dateOrder: 'DMY', port: 8787, publicUrl: null, signInHosts: ['claude.ai'], token: 'x'.repeat(40), ...extra,
  };
  const store = new Store(config, join(dir, 'store.db'));
  t.after(() => {
    store.close();
    wa.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const texts = (name: string) => store.messages(store.resolve(name), {}, 500).items.map((m) => `${m.sender}: ${m.text}`);
  return { dir, wa, store, say, texts, now };
}

test('reads chats, names and media from the Mac app, and leaves its files alone', (t) => {
  const { dir, store, say, texts } = setup(t);
  say(1, 9, 'hey', { mine: true });
  say(1, 5, null, { type: 1, title: 'look\nhere' });
  say(3, 4, 'hello', { member: 4 });
  say(4, 4, 'hi', { member: 5 });
  say(6, 1, 'status');
  say(8, 1, 'hidden words');
  const before = readFileSync(join(dir, 'ChatStorage.sqlite-wal'));
  assert.ok(store.sync(true) > 0);
  assert.deepEqual(texts('Dana'), ['Me: hey', 'Dana: <image> look\nhere']);
  assert.deepEqual(texts('Trip'), ['Yossi: hello']);
  assert.deepEqual(texts('Noise'), ['Noa: hi']);
  assert.equal(store.search('hidden', {}, 10).total, 0);
  assert.equal(store.search('status', {}, 10).total, 0);
  assert.deepEqual(readFileSync(join(dir, 'ChatStorage.sqlite-wal')), before);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('snapshot-')), []);
  assert.equal(store.sync(true), 0);
});

test('picks up new, edited, deleted and late messages without duplicates', (t) => {
  const { wa, store, say, texts } = setup(t);
  say(2, 300, 'old');
  const edited = say(2, 5, 'at 7');
  const gone = say(2, 4, 'oops');
  store.sync(true);
  wa.prepare('UPDATE ZWAMESSAGE SET ZTEXT = ? WHERE Z_PK = ?').run('at 8', edited);
  wa.prepare('DELETE FROM ZWAMESSAGE WHERE Z_PK = ?').run(gone);
  say(2, 200, 'arrived late');
  say(2, 1, 'new');
  store.sync(true);
  assert.deepEqual(texts('Avi'), ['Avi: old', 'Avi: arrived late', 'Avi: at 8', 'Avi: new']);

  wa.exec(`UPDATE Z_METADATA SET Z_UUID = 'reinstalled'; DELETE FROM ZWAMESSAGE WHERE ZTEXT <> 'new'`);
  store.sync(true);
  assert.deepEqual(texts('Avi'), ['Avi: new']);
});

test('who is waiting, and what is unread', (t) => {
  const { store, say } = setup(t);
  say(1, 9, 'hey', { mine: true });
  say(1, 5, 'coffee?');
  say(2, 5, 'thanks');
  say(2, 4, 'sure', { mine: true });
  say(3, 6, 'chat', { member: 4 });
  say(3, 5, `@${ME_PHONE} book it?`, { member: 4, meta: `..${ME_PHONE}@s.whatsapp.net..` });
  say(4, 5, 'lol', { member: 5, meta: 'someone else' });
  store.sync(true);
  assert.deepEqual(store.awaitingReply(14, 8).map((x) => [x.chat.name, x.unanswered]).sort(), [['Dana', 1], ['Trip', 1]]);
  assert.deepEqual(store.unread(5, false).map((u) => [u.chat.name, u.unread, u.tail.at(-1)!.text]), [['Dana', 2, 'coffee?']]);
  assert.deepEqual(store.unread(5, true).map((u) => u.chat.name).sort(), ['Dana', 'Noise', 'Trip']);
});

test('reminds once after a while, and again after you replied', (t) => {
  const { dir, store, say, now } = setup(t);
  const shown: Notice[] = [];
  const run = (hours: number) => checkAndNotify(store, dir, (n) => shown.push(n), new Date(now + hours * HOUR));
  say(2, 1, 'call me');
  run(0);
  assert.equal(shown.length, 0);
  run(3);
  run(4);
  assert.deepEqual(shown, [{ title: 'WhatsApp: 1 waiting for your reply', body: 'Avi.' }]);
  assert.match(readFileSync(reportPath(dir), 'utf8'), /last synced/);
  say(2, -5, 'done', { mine: true });
  run(5);
  say(2, -6, 'one more thing');
  run(6);
  run(10);
  assert.equal(shown.length, 2);
});

test('a database that is missing or changed is reported in plain words, and old data stays', (t) => {
  const { wa, store, say, texts } = setup(t);
  say(2, 5, 'hi');
  store.sync(true);
  wa.exec('ALTER TABLE ZWAMESSAGE RENAME COLUMN ZTEXT TO ZBODY');
  store.sync(true);
  assert.match([...store.problems.values()][0]!, /ZWAMESSAGE: ZTEXT/);
  assert.deepEqual(texts('Avi'), ['Avi: hi']);

  const other = setup(t, { macDatabase: '/nowhere/ChatStorage.sqlite' });
  other.store.sync(true);
  assert.match([...other.store.problems.values()][0]!, /not set up here/);
});
