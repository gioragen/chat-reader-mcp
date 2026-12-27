import { chmodSync, constants, copyFileSync, mkdtempSync, openSync, readdirSync, readSync, closeSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Kind } from './parse.ts';
import { clean, localIso } from './text.ts';

/** Where WhatsApp for Mac keeps its messages. The other files next to it are never opened. */
export const MAC_DATABASE = join(
  homedir(), 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite',
);

/** WhatsApp counts seconds from 2001-01-01 UTC. */
const APPLE_EPOCH = 978_307_200;
export const toApple = (d: Date) => d.getTime() / 1000 - APPLE_EPOCH;
const fromApple = (s: number) => new Date((s + APPLE_EPOCH) * 1000);

/** Direct chats, groups and communities. Leaves out broadcasts, statuses and channels. */
const SESSIONS = 's.ZSESSIONTYPE IN (0, 1, 4) AND s.ZHIDDEN IS NOT 1 AND s.ZREMOVED IS NOT 1';

const NEEDED: Record<string, string[]> = {
  ZWACHATSESSION: ['Z_PK', 'ZSESSIONTYPE', 'ZHIDDEN', 'ZREMOVED', 'ZPARTNERNAME', 'ZCONTACTJID', 'ZUNREADCOUNT'],
  ZWAMESSAGE: ['Z_PK', 'ZCHATSESSION', 'ZGROUPMEMBER', 'ZMEDIAITEM', 'ZISFROMME', 'ZMESSAGETYPE', 'ZMESSAGEDATE', 'ZSORT', 'ZTEXT'],
  ZWAGROUPMEMBER: ['Z_PK', 'ZCHATSESSION', 'ZMEMBERJID', 'ZCONTACTNAME', 'ZFIRSTNAME'],
  ZWAMEDIAITEM: ['Z_PK', 'ZTITLE', 'ZMETADATA'],
  ZWAPROFILEPUSHNAME: ['ZJID', 'ZPUSHNAME'],
  Z_METADATA: ['Z_UUID'],
};

const MEDIA: Record<number, string> = {
  1: 'image', 2: 'video', 3: 'voice message', 4: 'contact', 5: 'location', 8: 'document', 11: 'GIF', 15: 'sticker',
  46: 'poll', 54: 'video message',
};
const EVENTS: Record<number, string> = { 6: 'group change', 10: 'notice', 12: 'notice', 14: 'deleted message', 59: 'call' };

export interface MacChat {
  id: number;
  name: string;
  group: boolean;
  /** Below zero when a chat was marked as unread by hand. */
  unread: number;
}
export interface MacMessage {
  id: number;
  chatId: number;
  ts: string;
  sender: string | null;
  text: string;
  kind: Kind;
  mine: boolean;
  /** A group message that mentions you or replies to you. */
  forMe: boolean;
}

/** Changes whenever WhatsApp wrote something, and says when that was. */
export function macVersion(path: string): { version: string; syncedAt: Date } {
  const db = statSync(path);
  const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
  return {
    version: `${db.size}:${db.mtimeMs}:${wal?.size}:${wal?.mtimeMs}`,
    syncedAt: new Date(Math.max(db.mtimeMs, wal?.size ? wal.mtimeMs : 0)),
  };
}

/** Changes each time SQLite empties the log into the main file. */
function walStart(path: string): string {
  if (!statSync(`${path}-wal`, { throwIfNoEntry: false })) return '';
  const fd = openSync(`${path}-wal`, 'r');
  try {
    const head = Buffer.alloc(32);
    return head.toString('hex', 0, readSync(fd, head, 0, 32, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * A private, temporary copy of the database, so WhatsApp's own file is never opened by SQLite.
 * On the Mac's file system a copy next to the settings takes no time or space.
 */
export class MacSnapshot {
  readonly db: DatabaseSync;
  private dir: string;

  constructor(path: string, parent = tmpdir()) {
    for (const old of readdirSync(parent).filter((f) => f.startsWith('snapshot-'))) {
      const s = statSync(join(parent, old), { throwIfNoEntry: false });
      if (s && Date.now() - s.mtimeMs > 600_000) rmSync(join(parent, old), { recursive: true, force: true });
    }
    this.dir = mkdtempSync(join(parent, 'snapshot-')); // readable only by you
    try {
      const copy = join(this.dir, 'chats.sqlite');
      for (let attempt = 1; ; attempt++) {
        const before = walStart(path);
        copyFileSync(path, copy, constants.COPYFILE_FICLONE);
        rmSync(`${copy}-wal`, { force: true });
        if (before) copyFileSync(`${path}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE);
        // The two files only belong together when the log was not restarted in between.
        if (walStart(path) === before) break;
        if (attempt === 5) throw new Error('WhatsApp is busy writing. Try again in a minute.');
      }
      for (const f of readdirSync(this.dir)) chmodSync(join(this.dir, f), 0o600);
      this.db = new DatabaseSync(copy);
      this.checkColumns();
    } catch (e) {
      this.close();
      throw e;
    }
  }

  close(): void {
    try {
      this.db?.close();
    } finally {
      rmSync(this.dir, { recursive: true, force: true });
    }
  }

  private checkColumns(): void {
    for (const [table, columns] of Object.entries(NEEDED)) {
      const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
      const missing = columns.filter((c) => !have.has(c));
      if (missing.length) {
        throw new Error(`WhatsApp changed how it stores messages (${table}: ${missing.join(', ')}). The reader needs an update.`);
      }
    }
  }

  /** Stays the same until WhatsApp is reinstalled, when message numbers start again. */
  identity(): string {
    return (this.db.prepare('SELECT Z_UUID AS id FROM Z_METADATA').get() as { id: string }).id;
  }

  chats(): MacChat[] {
    const rows = this.db
      .prepare(`SELECT s.Z_PK AS id, s.ZPARTNERNAME AS name, s.ZCONTACTJID AS jid, s.ZSESSIONTYPE AS type,
                  coalesce(s.ZUNREADCOUNT, 0) AS unread FROM ZWACHATSESSION s WHERE ${SESSIONS} ORDER BY s.Z_PK`)
      .all() as { id: number; name: string | null; jid: string | null; type: number; unread: number }[];
    return rows.map((r) => ({
      id: r.id,
      name: clean(r.name ?? '').trim() || (r.jid ?? 'Unknown').split('@')[0]!,
      group: r.type !== 0,
      unread: r.unread,
    }));
  }

  /** Your own numbers inside WhatsApp: you are the one member that (almost) all groups share. */
  private ownIds(): string[] {
    const rows = this.db
      .prepare(`SELECT ZMEMBERJID AS jid FROM ZWAGROUPMEMBER WHERE ZMEMBERJID IS NOT NULL GROUP BY 1
                HAVING count(DISTINCT ZCHATSESSION) >= 3 AND count(DISTINCT ZCHATSESSION) * 2 >
                  (SELECT count(DISTINCT ZCHATSESSION) FROM ZWAGROUPMEMBER)`)
      .all() as { jid: string }[];
    return rows.map((r) => r.jid.split('@')[0]!).filter((x) => x.length >= 6);
  }

  /** Messages that are new since `afterId`, or dated `changedSince` or later. None before `floor`. */
  *messages(me: string, afterId: number, changedSince: number, floor: number): Generator<MacMessage> {
    // WhatsApp notes who is mentioned or quoted next to the message, not in its text.
    const own = this.ownIds();
    const forMe = own.map(() => 'instr(i.ZMETADATA, CAST(? AS BLOB)) > 0').join(' OR ') || '0';
    const rows = this.db
      .prepare(
        `SELECT m.Z_PK AS id, m.ZCHATSESSION AS chatId, m.ZMESSAGEDATE AS date, m.ZISFROMME AS mine, m.ZMESSAGETYPE AS type,
           m.ZTEXT AS text, i.ZTITLE AS title, s.ZSESSIONTYPE AS session, s.ZPARTNERNAME AS partner, s.ZCONTACTJID AS jid,
           g.ZCONTACTNAME AS contact, g.ZFIRSTNAME AS first, p.ZPUSHNAME AS push, g.ZMEMBERJID AS member,
           (m.ZISFROMME = 0 AND s.ZSESSIONTYPE <> 0 AND (${forMe})) AS forMe
         FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
           LEFT JOIN ZWAMEDIAITEM i ON i.Z_PK = m.ZMEDIAITEM
           LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK = m.ZGROUPMEMBER
           LEFT JOIN (SELECT ZJID, max(ZPUSHNAME) AS ZPUSHNAME FROM ZWAPROFILEPUSHNAME GROUP BY ZJID) p ON p.ZJID = g.ZMEMBERJID
         WHERE ${SESSIONS} AND m.ZMESSAGEDATE >= ? AND (m.Z_PK > ? OR m.ZMESSAGEDATE >= ?)
         ORDER BY m.ZMESSAGEDATE, m.ZSORT`,
      )
      .iterate(...own, floor, afterId, changedSince) as Iterable<{
        id: number; chatId: number; date: number; mine: number; type: number; text: string | null; title: string | null;
        session: number; partner: string | null; jid: string | null; contact: string | null; first: string | null;
        push: string | null; member: string | null; forMe: number | null;
      }>;
    const number = (jid: string | null) => (jid ?? 'Unknown').split('@')[0]!;
    for (const r of rows) {
      const names = r.session === 0 ? [r.partner, number(r.jid)] : [r.contact, r.first, r.push, number(r.member)];
      const sender = r.mine ? me : names.map((n) => clean(n ?? '').trim()).find(Boolean)!;
      const words = (r.text || r.title || '').trim();
      const media = MEDIA[r.type];
      const event = EVENTS[r.type] ?? (words || media ? undefined : `message of type ${r.type}, open WhatsApp to see it`);
      yield {
        id: r.id,
        chatId: r.chatId,
        ts: localIso(fromApple(r.date)),
        sender: event ? null : sender,
        text: event ? `(${event})` : media ? `<${media}>${words ? ` ${words}` : ''}` : words,
        kind: event ? 'event' : media ? 'media' : 'text',
        mine: r.mine === 1,
        forMe: r.forMe === 1,
      };
    }
  }
}

/** The snapshot goes next to the reader's own database, or in the system's temporary folder. */
export const snapshotParent = (storePath: string) => (storePath === ':memory:' ? tmpdir() : dirname(storePath));
