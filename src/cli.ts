#!/usr/bin/env node
import { mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { check, checkAndNotify, reportPath } from './check.ts';
import { configPath, connectionsPath, dataDir, dbPath, loadConfig, saveSetting } from './config.ts';
import { APPS, generic } from './connect.ts';
import { startHttp } from './http.ts';
import { every, installAgent, KEEP_RUNNING, onFolderChange, plist, uninstallAgent } from './launchd.ts';
import { signedIn, signOutAll } from './oauth.ts';
import { createServer } from './server.ts';
import { Store } from './store.ts';

const CLI = resolve(import.meta.dirname, 'cli.ts');
const LABEL = 'whatsapp-reader-mcp';
const WATCH_LABEL = `${LABEL}.watch`;

const HELP = `whatsapp-reader: read-only access to your WhatsApp chats, from WhatsApp for Mac or from exports

  setup               Create settings, read your chats, and add it to Claude Desktop and Claude Code
  connect <app>       Add it to one more agent: claude-desktop, claude-code, codex, gemini, cursor or other
  connect web <url>   Let apps in the cloud sign in, through an https address that leads here
  status              Bring in what is new and show what is there
  check               Show who is waiting for your reply, and what is unread
  watch install       Do that by itself, and notify you when somebody has waited a while (macOS)
  watch uninstall     Stop and remove it
  import <file...>    Import exports that are saved somewhere else (only with "source": "exports")
  stdio               Run for Claude Desktop or Claude Code (they start this themselves)
  http                Run the token-protected web endpoint
  service install     Keep the web endpoint running in the background (macOS)
  service uninstall   Stop and remove it
  token               Print the token, which is also the password on the sign-in page
  signed-in           List the apps that signed in over the internet
  sign-out            Disconnect all of them`;

function connect(app: string | undefined, address: string | undefined): void {
  if (app === 'web') {
    if (!address) throw new Error('Give the https address that leads to this computer: connect web https://...');
    const url = URL.canParse(address) ? new URL(address) : undefined;
    if (url?.protocol !== 'https:') throw new Error(`"${address}" is not an https address.`);
    saveSetting('publicUrl', url.origin);
    if (process.platform === 'darwin') background('service', 'install');
    else console.log('Now keep this running: node src/cli.ts http');
    console.log(`
Add a custom connector in the app you want to connect:
  Address: ${url.origin}/mcp
  When it opens the sign-in page, paste what "node src/cli.ts token" prints.`);
    return;
  }
  if (app === 'other') {
    console.log(`Add this to the app's MCP settings:\n${generic()}`);
    return;
  }
  const add = app ? APPS[app] : undefined;
  if (!add) throw new Error(`Use: connect ${[...Object.keys(APPS), 'other', 'web <address>'].join(' | ')}`);
  console.log(add());
}

function background(kind: 'service' | 'watch', action: string | undefined): void {
  if (action !== 'install' && action !== 'uninstall') throw new Error(`Use: ${kind} install, or ${kind} uninstall`);
  if (process.platform !== 'darwin') throw new Error(`"${kind}" is macOS only.`);
  const label = kind === 'service' ? LABEL : WATCH_LABEL;
  if (action === 'uninstall') {
    uninstallAgent(label);
    console.log(kind === 'service' ? 'Background service removed.' : 'Automatic checks removed.');
    return;
  }
  const { port, inbox, source } = loadConfig();
  const log = join(dataDir(), `${kind}.log`);
  if (kind === 'service') {
    installAgent(label, plist(label, [process.execPath, CLI, 'http'], log, KEEP_RUNNING));
    console.log(`Running at http://127.0.0.1:${port}/mcp, on this Mac only.`);
    return;
  }
  if (source === 'exports') mkdirSync(inbox, { recursive: true });
  const schedule = source === 'mac' ? every(15) : onFolderChange(inbox);
  installAgent(label, plist(label, [process.execPath, CLI, 'check', '--notify'], log, schedule));
  console.log(`${source === 'mac' ? 'Checking WhatsApp for Mac every 15 minutes' : `Watching ${inbox}`}\nWho is waiting is written to ${reportPath(dataDir())}`);
}

async function main([command, ...args]: string[]): Promise<void> {
  switch (command) {
    case 'setup': {
      const config = loadConfig();
      console.log(`Settings: ${configPath()}`);
      if (config.source === 'mac') {
        console.log('Reading your chats from WhatsApp for Mac. The first time can take a few minutes.');
        const store = new Store(config, dbPath(config));
        store.sync(true);
        const problem = [...store.problems.values()][0];
        console.log(problem ? `Problem: ${problem}` : `Chats read: ${store.chats().length}`);
        store.close();
      } else {
        mkdirSync(config.inbox, { recursive: true });
        console.log(`Exports folder: ${config.inbox}`);
      }
      if (args.includes('--no-connect')) return;
      console.log(APPS['claude-desktop']!());
      console.log(APPS['claude-code']!());
      console.log('For other agents: node src/cli.ts connect');
      return;
    }
    case 'status':
    case 'import': {
      const config = loadConfig();
      if (command === 'import' && config.source === 'mac') throw new Error('Importing files needs "source": "exports" in the settings.');
      const store = new Store(config, dbPath(config));
      let done = store.sync(true);
      for (const file of command === 'import' ? args : []) {
        const path = resolve(file);
        const s = statSync(path);
        if (store.importFile(path, s.mtime, `${s.size}:${s.mtimeMs}`)) done++;
      }
      console.log(`${config.source === 'mac' ? 'Source: WhatsApp for Mac' : `Exports folder: ${config.inbox}`}\nNew or refreshed: ${done}\nYou appear as: ${store.me().join(', ') || 'unknown'}`);
      for (const [f, p] of store.problems) console.log(`Problem: ${f}: ${p}`);
      for (const c of store.summaries()) {
        console.log(`- ${c.name}: ${c.count} messages, ${store.asOf} ${c.exportedAt.slice(0, 16).replace('T', ' ')}`);
      }
      store.close();
      return;
    }
    case 'check': {
      const config = loadConfig();
      const store = new Store(config, dbPath(config));
      try {
        // In the background nothing is printed, so chats do not end up in the log.
        if (args.includes('--notify')) checkAndNotify(store, dataDir());
        else console.log(check(store, dataDir()).report);
      } finally {
        store.close();
      }
      return;
    }
    case 'stdio': {
      const config = loadConfig();
      const store = new Store(config, dbPath(config));
      await createServer(store).connect(new StdioServerTransport());
      return;
    }
    case 'http': {
      const config = loadConfig();
      const store = new Store(config, dbPath(config), config.remoteHistoryDays);
      const { publicUrl, signInHosts } = config;
      await startHttp(store, config.token, config.port, publicUrl ? { publicUrl, signInHosts, connections: connectionsPath() } : undefined);
      console.log(`Listening on http://127.0.0.1:${config.port}/mcp`);
      return;
    }
    case 'connect':
      return connect(args[0], args[1]);
    case 'signed-in':
      console.log(signedIn(connectionsPath()).join('\n') || 'No app is signed in.');
      return;
    case 'sign-out':
      signOutAll(connectionsPath());
      console.log('All apps are signed out. An app that was given the token itself still works until you change it.');
      return;
    case 'service':
    case 'watch':
      return background(command, args[0]);
    case 'token':
      console.log(loadConfig().token);
      return;
    default:
      console.log(HELP);
      if (command && !/^(-h|--help|help)$/.test(command)) process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
