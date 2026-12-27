import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { MAC_DATABASE } from './macapp.ts';

const Schema = z.strictObject({
  /** Read WhatsApp for Mac's own database, or only the chats you export. */
  source: z.enum(['mac', 'exports']).default(process.platform === 'darwin' ? 'mac' : 'exports'),
  macDatabase: z.string().default(MAC_DATABASE),
  /** How much history to take from the Mac app. */
  macHistoryDays: z.number().int().positive().nullable().default(null),
  /** With the Mac app: remind you once a message has waited this long. */
  remindAfterHours: z.number().positive().default(3),
  /** Folder where you save exports. */
  inbox: z.string(),
  /** Your own name as it appears in exports. Worked out from direct chats when empty. */
  me: z.array(z.string()).default([]),
  /** Chats that are never imported or shown. */
  exclude: z.array(z.string()).default([]),
  /** When not empty, only these chats are imported and shown. */
  only: z.array(z.string()).default([]),
  /** How far back Claude can read over the internet connection. Local use sees everything. */
  remoteHistoryDays: z.number().int().positive().nullable().default(90),
  /** Used only when an export's dates are ambiguous. */
  dateOrder: z.enum(['DMY', 'MDY']).default('DMY'),
  /** The https address that leads to this computer, for apps that run in the cloud. Set by "connect web". */
  publicUrl: z.url({ protocol: /^https$/ }).nullable().default(null),
  /** Websites whose apps may ask you to sign in. */
  signInHosts: z.array(z.string()).default(['claude.ai', 'claude.com', 'chatgpt.com']),
  port: z.number().int().min(1024).max(65535).default(8787),
  /** Password for the internet connection. */
  token: z.string().min(32),
});
export type Config = z.infer<typeof Schema>;

export function dataDir(): string {
  return process.env.WHATSAPP_READER_HOME ?? join(homedir(), '.whatsapp-reader');
}
export const configPath = () => join(dataDir(), 'config.json');
/** Each source has its own database, so switching never mixes them. */
export const dbPath = (c: Config) => join(dataDir(), c.source === 'mac' ? 'messages-mac.db' : 'messages.db');

/** Which apps are signed in over the internet. */
export const connectionsPath = () => join(dataDir(), 'connections.json');

function defaultInbox(): string {
  const icloud = join(homedir(), 'Library/Mobile Documents/com~apple~CloudDocs');
  return join(existsSync(icloud) ? icloud : homedir(), 'WhatsApp Exports');
}

/** Read the settings, creating them (with a random token) on first run. */
export function loadConfig(): Config {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = configPath();
  if (!existsSync(path)) {
    const fresh = Schema.parse({ inbox: defaultInbox(), token: randomBytes(32).toString('base64url') });
    try {
      writeFileSync(path, JSON.stringify(fresh, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    } catch (e) {
      // Another copy of the server created it first.
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const parsed = Schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error(`Problem in ${path}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Change one setting and keep the rest of the file as the user wrote it. */
export function saveSetting<K extends keyof Config>(key: K, value: Config[K]): void {
  loadConfig(); // creates the file, and refuses to touch a broken one
  const path = configPath();
  const settings = { ...JSON.parse(readFileSync(path, 'utf8')), [key]: value };
  const parsed = Schema.safeParse(settings);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  writeFileSync(`${path}.tmp`, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
