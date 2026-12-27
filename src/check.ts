import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { line, when } from './server.ts';
import type { Store, Thread } from './store.ts';
import { localIso } from './text.ts';

const DAYS = 14;
const CONTEXT = 3;

/** What the last notification covered: the export time of each chat (with the Mac app: the chats already waiting then), and what failed. */
interface Seen {
  chats: Record<string, string>;
  problems: string[];
}
export interface Notice {
  title: string;
  body: string;
}
export interface Check {
  report: string;
  /** Null when nothing changed since the last notification. */
  notice: Notice | null;
}

export const reportPath = (dir: string) => join(dir, 'waiting.txt');
const seenPath = (dir: string) => join(dir, 'last-check.json');

function age(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} hours ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

function writeReport(store: Store, threads: Thread[], now: Date): string {
  const chats = store.chats();
  const out = [`Checked ${when(localIso(now))}. Chats imported: ${chats.length}.`];
  for (const [f, p] of store.problems) out.push(`Problem: ${f}: ${p}`);
  if (chats.length === 0) return [...out, 'No chats have been imported yet.', ''].join('\n');
  if (store.me().length === 0) out.push('Your own name is not known, so groups are left out. Set "me" in the settings.');
  const { asOf } = store;
  if (store.mac) out.push(`WhatsApp for Mac last synced ${when(chats[0]!.exportedAt)} (${age(chats[0]!.exportedAt, now)}).`);
  out.push(
    threads.length
      ? `Waiting for your reply when ${asOf} (last ${DAYS} days): ${threads.length}`
      : `Nobody was waiting for your reply when these chats were ${asOf} (last ${DAYS} days).`,
  );
  for (const t of threads) {
    out.push(
      `\n## ${t.chat.name}: ${t.unanswered} unanswered since ${when(t.waitingSince)}`,
      ...(store.mac ? [] : [`   Exported ${when(t.chat.exportedAt)} (${age(t.chat.exportedAt, now)}). A reply sent after that does not show here.`]),
      ...t.tail.map((m) => `   ${line(m)}`),
    );
  }
  if (store.mac) {
    const unread = store.unread(1, true);
    const direct = unread.filter((u) => !u.chat.group);
    out.push('', `Unread: ${direct.length} direct chats and ${unread.length - direct.length} groups.`);
    for (const u of direct) out.push(`- ${u.chat.name}: ${u.unread || 'marked as unread'}`);
    return [...out, ''].join('\n');
  }
  out.push('', 'Exports do not say which messages you have read, so unread messages cannot be listed.', '');
  return out.join('\n');
}

function readSeen(dir: string): Seen {
  try {
    const x = JSON.parse(readFileSync(seenPath(dir), 'utf8')) as Seen;
    return { chats: x.chats ?? {}, problems: x.problems ?? [] };
  } catch {
    return { chats: {}, problems: [] }; // first run, or a damaged file: notify again
  }
}

function writePrivate(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

const names = (all: string[]) => all.slice(0, 4).join(', ') + (all.length > 4 ? ` and ${all.length - 4} more` : '');

const failures = (failed: string[]) => (failed.length ? [`Could not read: ${names(failed)}.`] : []);

/** The Mac app shows its own banner for each new message, so this only speaks up once one has waited a while. */
function macNotice(store: Store, threads: Thread[], seen: Seen, failed: string[], now: Date): Notice | null {
  const late = localIso(new Date(now.getTime() - store.remindAfterHours * 3_600_000));
  const due = threads.filter((t) => t.waitingSince <= late && !(t.chat.name in seen.chats));
  if (due.length === 0 && failed.length === 0) return null;
  const waiting = due.length ? [`${names(due.map((t) => t.chat.name))}.`] : [];
  return {
    title: due.length ? `WhatsApp: ${due.length} waiting for your reply` : 'WhatsApp: cannot read your chats',
    body: [...waiting, ...failures(failed)].join(' '),
  };
}

/** Bring in what is new and work out who is waiting. */
export function check(store: Store, dir: string, now = new Date()): Check {
  store.sync(true);
  const threads = store.awaitingReply(DAYS, CONTEXT);
  const report = writeReport(store, threads, now);

  // Compared with the last notification, not with what this run imported: Claude may have
  // asked first, and then the new export is already in the database.
  const seen = readSeen(dir);
  const failed = [...store.problems.keys()].filter((f) => !seen.problems.includes(f));
  if (store.mac) return { report, notice: macNotice(store, threads, seen, failed, now) };
  const updated = new Set(store.chats().filter((c) => seen.chats[c.name] !== c.exportedAt).map((c) => c.name));
  if (updated.size === 0 && failed.length === 0) return { report, notice: null };

  const waiting = threads.map((t) => t.chat.name).filter((n) => updated.has(n));
  const body: string[] = [];
  if (updated.size) {
    body.push(waiting.length ? `${names(waiting)}.` : 'Nobody was waiting when you exported.');
    body.push(`Checked ${updated.size} new ${updated.size === 1 ? 'export' : 'exports'}.`);
  }
  body.push(...failures(failed));
  const title = waiting.length
    ? `WhatsApp: ${waiting.length} waiting for your reply`
    : updated.size ? 'WhatsApp: no replies due' : 'WhatsApp: problem with an export';
  return { report, notice: { title, body: body.join(' ') } };
}

/** Shows a banner. The text is passed as arguments, so a chat name can never run as script. */
export function showBanner(n: Notice): void {
  const script = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
  execFileSync('/usr/bin/osascript', ['-e', script, n.title, n.body], { stdio: ['ignore', 'ignore', 'inherit'] });
}

/** The background run: save the report, and notify once per change. Returns the notice shown, if any. */
export function checkAndNotify(
  store: Store, dir: string, show: (n: Notice) => void = showBanner, now = new Date(),
): Notice | null {
  const { report, notice } = check(store, dir, now);
  writePrivate(reportPath(dir), report);
  if (notice) show(notice); // if this fails the state is not saved, so the next run tries again
  const late = localIso(new Date(now.getTime() - store.remindAfterHours * 3_600_000));
  const chats = Object.fromEntries(
    store.mac
      ? store.awaitingReply(DAYS, 1).filter((t) => t.waitingSince <= late).map((t) => [t.chat.name, t.waitingSince])
      : store.chats().map((c) => [c.name, c.exportedAt]),
  );
  const seen: Seen = { chats, problems: [...store.problems.keys()] };
  // With the Mac app a chat leaves this list once you reply, so the next message there counts again.
  if (store.mac || notice || !existsSync(seenPath(dir)) || seen.problems.length !== readSeen(dir).problems.length) {
    writePrivate(seenPath(dir), JSON.stringify(seen));
  }
  return notice;
}
