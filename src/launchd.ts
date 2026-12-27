import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const agentsDir = () => join(homedir(), 'Library/LaunchAgents');
const plistPath = (label: string) => join(agentsDir(), `${label}.plist`);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Stays up all the time, and is started again if it stops. */
export const KEEP_RUNNING = `  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>`;

/**
 * Runs once each time something changes in the folder. The interval is a safety net for exports
 * that were still downloading from iCloud, or that arrived while the Mac slept.
 */
export const onFolderChange = (folder: string) => `  <key>WatchPaths</key>
  <array>
    <string>${esc(folder)}</string>
  </array>
  <key>StartInterval</key><integer>900</integer>
  <key>MaterializeDatalessFiles</key><true/>`;

/** Runs once every so many minutes, and after the Mac wakes up. */
export const every = (minutes: number) => `  <key>StartInterval</key><integer>${minutes * 60}</integer>`;

export function plist(label: string, command: string[], log: string, schedule: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((c) => `    <string>${esc(c)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
${schedule}
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`;
}

const domain = () => `gui/${process.getuid!()}`;

export function uninstallAgent(label: string): void {
  try {
    execFileSync('launchctl', ['bootout', `${domain()}/${label}`], { stdio: 'ignore' });
  } catch {
    // It was not running.
  }
  if (existsSync(plistPath(label))) unlinkSync(plistPath(label));
}

export function installAgent(label: string, content: string): void {
  uninstallAgent(label);
  mkdirSync(agentsDir(), { recursive: true });
  writeFileSync(plistPath(label), content);
  execFileSync('launchctl', ['bootstrap', domain(), plistPath(label)], { stdio: 'inherit' });
}
