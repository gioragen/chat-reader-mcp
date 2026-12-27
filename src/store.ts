import { chmodSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strFromU8, unzipSync } from 'fflate';
import type { Config } from './config.ts';
import { MacSnapshot, macVersion, snapshotParent, toApple } from './macapp.ts';
import { chatNameFromFile, parseChat, type Kind, type Message } from './parse.ts';
import { daysAgo, localIso, looseKey, norm } from './text.ts';

const MAX_TEXT_BYTES = 200 * 1024 * 1024;
const RESCAN_MS = 2000;
const MAC_RESCAN_MS = 15_000;
/** Recent messages are read again each time, which picks up edits and deletions. */
const REREAD_DAYS = 3;
const MINE = 1;
const FOR_ME = 2;

export interface Chat {
  id: number;
  name: string;
  /** When the newest export was made, or the Mac app last synced. Anything later is unknown. */
  exportedAt: string;
}
export interface ChatSummary extends Chat {
  group: boolean;
  count: number;
  last: Message;
}
export interface Hit extends Message {
  chat: string;
}
export interface Thread {
  chat: ChatSummary;
  waitingSince: string;
  unanswered: number;
  tail: Message[];
}
export interface Unread {
  chat: ChatSummary;
  /** Zero when the chat was marked as unread by hand. */
  unread: number;
  tail: Message[];
}
export interface Range {
  since?: string | undefined;
  until?: string | undefined;
}

type Row = { ts: string; sender: string | null; text: string; kind: string };
const toMessage = (r: Row): Message => ({ ts: r.ts, sender: r.sender, text: r.text, kind: r.kind as Kind });

/** "Dana 2" and "Dana (2)" are how a second copy of "Dana" gets saved. */
const withoutCopyNumber = (name: string) => name.replace(/\s*(?:\(\d+\)|\s\d+)$/, '');

export function readExport(path: string): string {
  if (/\.txt$/i.test(path)) return readFileSync(path, 'utf8');
  const files = unzipSync(readFileSync(path), {
    filter: (f) => {
      if (!/\.txt$/i.test(f.name)) return false; // photos and videos are never unpacked
      if (f.originalSize > MAX_TEXT_BYTES) throw new Error('The chat text inside this ZIP is too large.');
      return true;
    },
  });
  const names = Object.keys(files);
  const chat =
    names.find((n) => /(^|\/)_chat\.txt$/i.test(n)) ??
    names.find((n) => /whatsapp/i.test(basename(n))) ??
    names[0];
  if (!chat) throw new Error('This ZIP has no chat text in it.');
  return strFromU8(files[chat]!);
}

export class Store {
  readonly problems = new Map<string, string>();
  private db: DatabaseSync;
  private config: Config;
  private historyDays: number | null;
  private path: string;
  private lastScan = 0;

  constructor(config: Config, path: string, historyDays: number | null = null) {
    this.config = config;
    this.historyDays = historyDays;
    this.path = path;
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 60000;
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, base TEXT NOT NULL, exported_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, ts TEXT NOT NULL,
        sender TEXT, text TEXT NOT NULL, norm TEXT NOT NULL, kind TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_time ON messages (chat_id, ts, id);
      CREATE TABLE IF NOT EXISTS imports (path TEXT PRIMARY KEY, version TEXT NOT NULL);
    `);
    if (config.source === 'mac') {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mac_chats (id INTEGER PRIMARY KEY, is_group INTEGER NOT NULL, unread INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS mac_flags (id INTEGER PRIMARY KEY, flag INTEGER NOT NULL);
      `);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------- importing ----------

  /** Import whatever is new in the inbox. Cheap when nothing changed, so it runs before every read. */
  sync(force = false): number {
    const wait = this.config.source === 'mac' ? MAC_RESCAN_MS : RESCAN_MS;
    if (!force && Date.now() - this.lastScan < wait) return 0;
    this.lastScan = Date.now();
    if (this.config.source === 'mac') return this.syncMac();
    const { inbox } = this.config;
    this.problems.clear();
    let entries: { path: string; mtime: Date; version: string }[];
    try {
      entries = readdirSync(inbox)
        .filter((f) => /\.(zip|txt)$/i.test(f) && !f.startsWith('.'))
        .map((f) => {
          const path = join(inbox, f);
          const s = statSync(path);
          return { path, mtime: s.mtime, version: `${s.size}:${s.mtimeMs}` };
        });
    } catch (e) {
      this.problems.set(inbox, `Cannot read the exports folder: ${(e as Error).message}`);
      return 0;
    }
    entries.sort((a, b) => a.mtime.getTime() - b.mtime.getTime());
    let done = 0;
    for (const e of entries) {
      try {
        if (this.importFile(e.path, e.mtime, e.version)) done++;
      } catch (err) {
        // Not recorded as done, so a file that is still downloading from iCloud is tried again.
        this.problems.set(basename(e.path), (err as Error).message);
      }
    }
    return done;
  }

  /** Bring over what WhatsApp for Mac added since the last time. */
  private syncMac(): number {
    this.problems.clear();
    const { macDatabase, macHistoryDays, me, only, exclude } = this.config;
    try {
      const { version, syncedAt } = macVersion(macDatabase);
      if (this.imported('version') === version && this.imported('settings') === JSON.stringify([macHistoryDays, me, only, exclude])) return 0;
      const snapshot = new MacSnapshot(macDatabase, snapshotParent(this.path));
      try {
        return this.mergeMac(snapshot, version, syncedAt);
      } finally {
        snapshot.close();
      }
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException;
      const hint =
        code === 'EPERM' || code === 'EACCES'
          ? 'macOS is blocking it. Allow Full Disk Access for the app that runs this, in System Settings, Privacy & Security.'
          : code === 'ENOENT' ? 'WhatsApp for Mac is not set up here, or it keeps its messages somewhere else.' : message;
      this.problems.set('WhatsApp for Mac', `Cannot read its messages. ${hint}`);
      return 0;
    }
  }

  private imported(key: string): string | undefined {
    return (this.db.prepare('SELECT version FROM imports WHERE path = ?').get(key) as { version: string } | undefined)?.version;
  }

  private mergeMac(snapshot: MacSnapshot, version: string, syncedAt: Date): number {
    const { macHistoryDays, me, only, exclude } = this.config;
    const settings = JSON.stringify([macHistoryDays, me, only, exclude]);
    const identity = snapshot.identity();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const startOver = this.imported('identity') !== identity || this.imported('settings') !== settings;
      if (startOver) this.db.exec('DELETE FROM messages; DELETE FROM chats; DELETE FROM mac_chats; DELETE FROM mac_flags; DELETE FROM imports');
      const lastSync = this.imported('synced');
      // Another copy of the server may have been faster with a newer snapshot.
      if (lastSync && Number(lastSync) > syncedAt.getTime()) {
        this.db.exec('COMMIT');
        return 0;
      }
      const reread = lastSync ? new Date(Number(lastSync) - REREAD_DAYS * 86_400_000) : new Date(0);

      const allowed = new Set<number>();
      const taken = new Set<string>();
      this.db.exec('DELETE FROM chats; DELETE FROM mac_chats');
      const addChat = this.db.prepare('INSERT INTO chats (id, name, base, exported_at) VALUES (?, ?, ?, ?)');
      const addState = this.db.prepare('INSERT INTO mac_chats VALUES (?, ?, ?)');
      for (const c of snapshot.chats()) {
        if (!this.allowed(c.name)) continue;
        let unique = c.name;
        for (let n = 2; taken.has(unique); n++) unique = `${c.name} (${n})`;
        taken.add(unique);
        allowed.add(c.id);
        addChat.run(c.id, unique, norm(c.name), localIso(syncedAt));
        addState.run(c.id, c.group ? 1 : 0, c.unread);
      }

      const { last } = this.db.prepare('SELECT coalesce(max(id), 0) AS last FROM messages').get() as { last: number };
      if (!startOver) this.db.prepare('DELETE FROM messages WHERE ts >= ?').run(localIso(reread));
      const add = this.db.prepare(
        'INSERT OR REPLACE INTO messages (id, chat_id, ts, sender, text, norm, kind) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const flag = this.db.prepare('INSERT OR REPLACE INTO mac_flags VALUES (?, ?)');
      const floor = macHistoryDays === null ? new Date(0) : new Date(Date.now() - macHistoryDays * 86_400_000);
      let done = 0;
      for (const m of snapshot.messages(me[0] ?? 'Me', last, toApple(reread), toApple(floor))) {
        if (!allowed.has(m.chatId)) continue;
        add.run(m.id, m.chatId, m.ts, m.sender, m.text, norm(m.text), m.kind);
        if (m.mine || m.forMe) flag.run(m.id, m.mine ? MINE : FOR_ME);
        done++;
      }
      const note = this.db.prepare('INSERT OR REPLACE INTO imports VALUES (?, ?)');
      note.run('identity', identity);
      note.run('settings', settings);
      note.run('version', version);
      note.run('synced', String(syncedAt.getTime()));
      this.db.exec('COMMIT');
      return done;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  importFile(path: string, mtime: Date, version: string): boolean {
    const seen = this.db.prepare('SELECT version FROM imports WHERE path = ?');
    const isDone = () => (seen.get(path) as { version: string } | undefined)?.version === version;
    if (isDone()) return false;
    const name = chatNameFromFile(basename(path));
    if (!this.allowed(name)) return false;
    const messages = parseChat(readExport(path), this.config.dateOrder);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const fresh = !isDone(); // another copy of the server may have just imported it
      if (fresh) {
        this.merge(name, messages, localIso(mtime));
        this.db.prepare('INSERT OR REPLACE INTO imports VALUES (?, ?)').run(path, version);
      }
      this.db.exec('COMMIT');
      return fresh;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * An export holds the full chat as it is now, so it replaces what we had for the same period.
   * That keeps edits, deletions and renamed contacts right and never leaves duplicates.
   */
  private merge(name: string, messages: Message[], exportedAt: string): void {
    const chatId = this.findOrCreateChat(name, messages, exportedAt);
    let first = messages[0]!.ts;
    let last = first;
    for (const m of messages) {
      if (m.ts < first) first = m.ts;
      if (m.ts > last) last = m.ts;
    }
    const have = this.db
      .prepare('SELECT min(ts) AS first, max(ts) AS last FROM messages WHERE chat_id = ?')
      .get(chatId) as { first: string | null; last: string | null };

    let add = messages;
    if (have.first !== null && have.last !== null && last < have.last) {
      add = messages.filter((m) => m.ts < have.first!); // older export: only fills in earlier history
    } else {
      add = this.withLostHistory(chatId, first, messages);
      this.db.prepare('DELETE FROM messages WHERE chat_id = ? AND ts >= ?').run(chatId, first);
      this.db.prepare('UPDATE chats SET exported_at = max(exported_at, ?) WHERE id = ?').run(exportedAt, chatId);
    }
    const insert = this.db.prepare(
      'INSERT INTO messages (chat_id, ts, sender, text, norm, kind) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const m of add) insert.run(chatId, m.ts, m.sender, m.text, norm(m.text), m.kind);
  }

  /**
   * WhatsApp on the Mac can hold only part of a chat. A few missing messages were deleted or edited,
   * but many missing at once means a hole in the export, so what we already had is kept.
   */
  private withLostHistory(chatId: number, first: string, messages: Message[]): Message[] {
    const key = (m: Message) => `${m.ts.slice(0, 16)}|${norm(m.text)}`;
    const incoming = new Set(messages.map(key));
    const had = (this.db
      .prepare(`SELECT ts, sender, text, kind FROM messages WHERE chat_id = ? AND ts >= ? AND kind <> 'event' ORDER BY ts, id`)
      .all(chatId, first) as Row[]).map(toMessage);
    const lost = had.filter((m) => !incoming.has(key(m)));
    if (lost.length <= 20 || lost.length <= had.length / 10) return messages;
    return [...messages, ...lost].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  }

  /**
   * Saving the same chat twice gives "Dana 2.zip", which must join "Dana". A group really named
   * "Team 2", or a second contact called Dana, must not. Shared messages settle it.
   */
  private findOrCreateChat(name: string, messages: Message[], exportedAt: string): number {
    const stripped = withoutCopyNumber(name);
    const candidates = this.db
      .prepare('SELECT id, name FROM chats WHERE base IN (?, ?) ORDER BY id')
      .all(norm(name), norm(stripped)) as { id: number; name: string }[];
    const key = (ts: string, text: string) => `${ts.slice(0, 16)}|${norm(text)}`;
    const incoming = new Set(messages.filter((m) => m.kind !== 'event').map((m) => key(m.ts, m.text)));
    let first = messages[0]!.ts;
    for (const m of messages) if (m.ts < first) first = m.ts;

    const conflicting = new Set<number>();
    for (const c of candidates) {
      const recent = this.db
        .prepare(`SELECT ts, text FROM messages WHERE chat_id = ? AND ts >= ? AND kind <> 'event'
                  ORDER BY ts DESC LIMIT 500`)
        .all(c.id, first) as { ts: string; text: string }[];
      if (recent.some((r) => incoming.has(key(r.ts, r.text)))) return c.id;
      if (recent.length > 0) conflicting.add(c.id);
    }
    const exact = candidates.find((c) => norm(c.name) === norm(name) && !conflicting.has(c.id));
    if (exact) return exact.id;

    let unique = name;
    const taken = this.db.prepare('SELECT 1 FROM chats WHERE name = ?');
    for (let n = 2; taken.get(unique); n++) unique = `${name} (${n})`;
    const r = this.db
      .prepare('INSERT INTO chats (name, base, exported_at) VALUES (?, ?, ?)')
      .run(unique, norm(name), exportedAt);
    return Number(r.lastInsertRowid);
  }

  // ---------- reading ----------

  get mac(): boolean {
    return this.config.source === 'mac';
  }

  /** The word that goes with `exportedAt`. */
  get asOf(): string {
    return this.mac ? 'synced' : 'exported';
  }

  get remindAfterHours(): number {
    return this.config.remindAfterHours;
  }

  private allowed(name: string): boolean {
    const names = [norm(name), norm(withoutCopyNumber(name))];
    const { only, exclude } = this.config;
    if (exclude.some((x) => names.includes(norm(x)))) return false;
    return only.length === 0 || only.some((x) => names.includes(norm(x)));
  }

  private floor(since?: string): string {
    const limit = this.historyDays === null ? '' : daysAgo(this.historyDays);
    return since && since > limit ? since : limit;
  }

  chats(): Chat[] {
    const rows = this.db.prepare('SELECT id, name, base, exported_at FROM chats').all() as {
      id: number; name: string; base: string; exported_at: string;
    }[];
    return rows
      .filter((r) => this.allowed(r.name) && this.allowed(r.base))
      .map((r) => ({ id: r.id, name: r.name, exportedAt: r.exported_at }));
  }

  private senders(chatId: number): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT sender FROM messages WHERE chat_id = ? AND kind <> 'event' AND sender IS NOT NULL`)
      .all(chatId) as { sender: string }[];
    return rows.map((r) => r.sender);
  }

  private isGroupChat(chat: Chat): boolean {
    if (!this.mac) return this.isGroup(chat, this.senders(chat.id));
    const r = this.db.prepare('SELECT is_group AS g FROM mac_chats WHERE id = ?').get(chat.id) as { g: number } | undefined;
    return r?.g === 1;
  }

  private isGroup(chat: Chat, senders: string[]): boolean {
    if (senders.length <= 1) return false;
    return senders.length > 2 || !senders.some((s) => looseKey(s) === looseKey(chat.name));
  }

  /** Your name: from settings, or the person who is always on the other side of direct chats. */
  me(): string[] {
    if (this.config.me.length) return this.config.me;
    if (this.mac) return ['Me'];
    const votes = new Map<string, number>();
    for (const c of this.chats()) {
      const s = this.senders(c.id);
      if (s.length !== 2 || this.isGroup(c, s)) continue;
      const other = s.find((x) => looseKey(x) !== looseKey(c.name));
      if (other) votes.set(other, (votes.get(other) ?? 0) + 1);
    }
    const best = [...votes].sort((a, b) => b[1] - a[1])[0];
    return best ? [best[0]] : [];
  }

  /** Newest chat first. */
  summaries(): ChatSummary[] {
    const stats = this.db.prepare('SELECT count(*) AS n FROM messages WHERE chat_id = ? AND ts >= ?');
    const last = this.db.prepare(
      `SELECT ts, sender, text, kind FROM messages WHERE chat_id = ? AND ts >= ?
       ORDER BY kind = 'event', ts DESC, id DESC LIMIT 1`,
    );
    const out: ChatSummary[] = [];
    for (const c of this.chats()) {
      const row = last.get(c.id, this.floor()) as Row | undefined;
      if (!row) continue;
      const { n } = stats.get(c.id, this.floor()) as { n: number };
      out.push({ ...c, group: this.isGroupChat(c), count: n, last: toMessage(row) });
    }
    return out.sort((a, b) => (a.last.ts < b.last.ts ? 1 : -1));
  }

  /** Find one chat by name. Throws a message Claude can act on when none or several match. */
  resolve(name: string): Chat {
    const all = this.chats();
    const n = norm(name);
    const exact = all.filter((c) => norm(c.name) === n);
    const hits = exact.length ? exact : all.filter((c) => norm(c.name).includes(n));
    if (hits.length === 1) return hits[0]!;
    if (hits.length === 0) throw new Error(`No exported chat matches "${name}". Use list_chats to see what is available.`);
    throw new Error(`Several chats match "${name}": ${hits.map((h) => h.name).join(', ')}. Use the full name.`);
  }

  /** Newest `limit` messages in the range, returned oldest first. */
  messages(chat: Chat, range: Range, limit: number, skip = 0): { total: number; items: Message[] } {
    const args = [chat.id, this.floor(range.since), range.until ?? '9999'] as const;
    const where = 'chat_id = ? AND ts >= ? AND ts <= ?';
    const { n } = this.db.prepare(`SELECT count(*) AS n FROM messages WHERE ${where}`).get(...args) as { n: number };
    const rows = this.db
      .prepare(`SELECT ts, sender, text, kind FROM messages WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, skip) as Row[];
    return { total: n, items: rows.reverse().map(toMessage) };
  }

  /** Every word must appear. Matches inside words, which Hebrew prefixes need. Newest first. */
  search(query: string, range: Range, limit: number, chat?: Chat, sender?: string): { total: number; items: Hit[] } {
    const words = norm(query).split(' ').filter(Boolean);
    if (words.length === 0) throw new Error('Give at least one word to search for.');
    const chats = new Map((chat ? [chat] : this.chats()).map((c) => [c.id, c.name]));
    const rows = this.db
      .prepare(
        `SELECT chat_id, ts, sender, text, kind FROM messages
         WHERE ts >= ? AND ts <= ? AND kind <> 'event' ${words.map(() => 'AND instr(norm, ?) > 0').join(' ')}
         ORDER BY ts DESC, id DESC`,
      )
      .all(this.floor(range.since), range.until ?? '9999', ...words) as (Row & { chat_id: number })[];
    const items = rows
      .filter((r) => chats.has(r.chat_id) && (!sender || norm(r.sender ?? '').includes(norm(sender))))
      .map((r) => ({ ...toMessage(r), chat: chats.get(r.chat_id)! }));
    return { total: items.length, items: items.slice(0, limit) };
  }

  /** Chats with messages you have not opened. Only the Mac app knows this. */
  unread(tail: number, groups: boolean): Unread[] {
    if (!this.mac) return [];
    const count = this.db.prepare('SELECT unread FROM mac_chats WHERE id = ?');
    const out: Unread[] = [];
    for (const chat of this.summaries()) {
      const { unread } = count.get(chat.id) as { unread: number };
      if (unread === 0 || (chat.group && !groups)) continue;
      const n = Math.max(unread, 0);
      out.push({ chat, unread: n, tail: this.messages(chat, {}, Math.min(n || 1, tail)).items });
    }
    return out;
  }

  /**
   * Chats where somebody wrote after your last message. Groups count only when you are mentioned
   * (or, in the Mac app, also when somebody replied to you).
   */
  awaitingReply(days: number, tail: number): Thread[] {
    const me = new Set(this.me().map(looseKey));
    const mentions = this.me().map((m) => '@' + norm(m));
    const since = this.floor(daysAgo(days));
    const all = this.db.prepare(
      this.mac
        ? `SELECT ts, sender, text, kind, flag FROM messages LEFT JOIN mac_flags USING (id)
           WHERE chat_id = ? AND ts >= ? AND kind <> 'event' ORDER BY ts, id`
        : `SELECT ts, sender, text, kind FROM messages WHERE chat_id = ? AND ts >= ? AND kind <> 'event' ORDER BY ts, id`,
    );
    const out: Thread[] = [];
    for (const chat of this.summaries()) {
      if (chat.last.ts < since) continue;
      const rows = all.all(chat.id, since) as (Row & { flag?: number | null })[];
      const items = rows.map(toMessage);
      const mine = (m: Message, i: number) =>
        this.mac ? rows[i]!.flag === MINE
        : me.size ? me.has(looseKey(m.sender ?? '')) : !chat.group && looseKey(m.sender ?? '') !== looseKey(chat.name);
      const start = items.findLastIndex(mine) + 1;
      const after = items.slice(start);
      if (after.length === 0) continue;
      let from = 0;
      if (chat.group) {
        from = after.findIndex((m, i) => this.mac ? rows[start + i]!.flag === FOR_ME : mentions.some((x) => norm(m.text).includes(x)));
        if (from < 0) continue;
      }
      out.push({
        chat,
        waitingSince: after[from]!.ts,
        unanswered: after.length - from,
        tail: items.slice(-tail),
      });
    }
    return out;
  }
}
