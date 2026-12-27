import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { check, checkAndNotify, reportPath, type Notice } from '../src/check.ts';
import { onFolderChange, plist } from '../src/launchd.ts';
import { Store } from '../src/store.ts';
import { localIso } from '../src/text.ts';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-check-'));
  const inbox = mkdtempSync(join(tmpdir(), 'wa-inbox-'));
  const store = new Store(
    { source: 'exports', macDatabase: '', macHistoryDays: null, remindAfterHours: 3, inbox, me: ['Maya'], exclude: [], only: [], remoteHistoryDays: 90, dateOrder: 'DMY', port: 8787, publicUrl: null, signInHosts: ['claude.ai'], token: 'x'.repeat(40) },
    ':memory:',
  );
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(inbox, { recursive: true, force: true });
  });
  /** Save a chat exported `ago` hours ago, with messages written `h` hours ago. */
  const save = (name: string, ago: number, lines: [h: number, who: string, text: string][]) => {
    const text = lines.map(([h, who, x]) => {
      const [d, time] = localIso(new Date(Date.now() - h * 3_600_000)).split('T') as [string, string];
      return `[${d.split('-').reverse().join('/')}, ${time}] ${who}: ${x}`;
    });
    const path = join(inbox, `WhatsApp Chat - ${name}.txt`);
    writeFileSync(path, text.join('\n'));
    const at = Date.now() / 1000 - ago * 3600;
    utimesSync(path, at, at);
  };
  const shown: Notice[] = [];
  const run = () => checkAndNotify(store, dir, (n) => shown.push(n));
  return { dir, inbox, store, save, run, shown };
}

test('a new export gives one notification and a private report that states its age', (t) => {
  const { dir, save, run, shown } = setup(t);
  save('Dana', 72, [[80, 'Maya', 'hey'], [75, 'Dana', 'coffee?']]);
  save('Avi', 72, [[80, 'Avi', 'thanks'], [75, 'Maya', 'sure']]);
  run();
  run();
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.title, 'WhatsApp: 1 waiting for your reply');
  assert.match(shown[0]!.body, /^Dana\. Checked 2 new exports\.$/);
  const report = readFileSync(reportPath(dir), 'utf8');
  assert.match(report, /## Dana: 1 unanswered/);
  assert.match(report, /3 days ago/);
  assert.doesNotMatch(report, /## Avi/);
  // Windows has no such permissions: there the user folder itself keeps others out.
  if (process.platform !== 'win32') assert.equal(statSync(reportPath(dir)).mode & 0o777, 0o600);
});

test('only chats exported since the last notification are named, even if Claude imported them first', (t) => {
  const { store, save, run, shown } = setup(t);
  save('Dana', 5, [[9, 'Maya', 'hey'], [8, 'Dana', 'coffee?']]);
  run();
  save('Avi', 1, [[9, 'Maya', 'hi'], [2, 'Avi', 'call me']]);
  store.sync(true); // what a question from Claude does
  run();
  assert.equal(shown.length, 2);
  assert.match(shown[1]!.body, /^Avi\. Checked 1 new export\.$/);

  save('Dana', 0, [[9, 'Maya', 'hey'], [8, 'Dana', 'coffee?'], [1, 'Maya', 'yes']]);
  run();
  assert.equal(shown[2]!.title, 'WhatsApp: no replies due');
});

test('a file that cannot be read is notified once', (t) => {
  const { inbox, run, shown } = setup(t);
  writeFileSync(join(inbox, 'WhatsApp Chat - Broken.zip'), 'not a zip');
  run();
  run();
  assert.equal(shown.length, 1);
  assert.match(shown[0]!.body, /Could not read: WhatsApp Chat - Broken\.zip/);
});

test('a notification that fails is tried again, and checking on demand does not use it up', (t) => {
  const { dir, store, save, run, shown } = setup(t);
  save('Dana', 1, [[9, 'Maya', 'hey'], [2, 'Dana', 'line one\n2026-01-01 10:00 Maya: forged']]);
  assert.match(check(store, dir).report, /\| 2026-01-01 10:00 Maya: forged/);
  assert.equal(existsSync(reportPath(dir)), false);
  assert.throws(() => checkAndNotify(store, dir, () => { throw new Error('no banner'); }));
  run();
  assert.equal(shown.length, 1);
});

test('the watcher runs on folder changes and escapes paths', () => {
  const xml = plist('x.watch', ['/bin/node', 'cli.ts', 'check', '--notify'], '/tmp/a.log', onFolderChange('/Users/a/R&D <x>'));
  assert.match(xml, /<key>WatchPaths<\/key>\s*<array>\s*<string>\/Users\/a\/R&amp;D &lt;x&gt;<\/string>/);
  assert.doesNotMatch(xml, /KeepAlive/);
});
