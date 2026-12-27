import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const NAME = 'whatsapp-reader';
const CLI = resolve(import.meta.dirname, 'cli.ts');
const COMMAND = [process.execPath, CLI, 'stdio'] as const;

const entry = () => ({ command: COMMAND[0], args: COMMAND.slice(1) });

/** What most apps accept in their MCP settings file. */
export const generic = () => JSON.stringify({ mcpServers: { [NAME]: entry() } }, null, 2);

function claudeDesktopFile(): string {
  const base =
    process.platform === 'darwin' ? join(homedir(), 'Library/Application Support')
    : process.platform === 'win32' ? process.env.APPDATA ?? join(homedir(), 'AppData/Roaming')
    : process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return join(base, 'Claude/claude_desktop_config.json');
}

/** Adds the server to an app's own settings file, keeping everything else in it and a copy of how it was. */
export function addToFile(app: string, file: string, after: string): string {
  if (!existsSync(dirname(file))) return `${app}: not found, skipped.`;
  let config: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return `${app}: ${file} is not valid JSON, so it was left alone. Fix it and try again.`;
    }
    copyFileSync(file, `${file}.before-${NAME}`);
  }
  const servers = (config.mcpServers ?? {}) as Record<string, unknown>;
  config.mcpServers = { ...servers, [NAME]: entry() };
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return `${app}: added. ${after}`;
}

/** Adds the server with the app's own command, or says which command to run. */
function addWithCommand(app: string, program: string, remove: string[], add: string[]): string {
  try {
    execFileSync(program, remove, { stdio: 'ignore' });
  } catch {
    // Not there yet, or the program is missing. The next step tells which.
  }
  try {
    execFileSync(program, add, { stdio: 'ignore' });
    return `${app}: added for all projects. Start a new session to use it.`;
  } catch {
    const shown = add.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    return `${app}: could not add it automatically. Run:\n  ${program} ${shown}`;
  }
}

export const APPS: Record<string, () => string> = {
  'claude-desktop': () => addToFile('Claude Desktop', claudeDesktopFile(), 'Quit Claude fully and open it again.'),
  'claude-code': () =>
    addWithCommand('Claude Code', 'claude', ['mcp', 'remove', '--scope', 'user', NAME], ['mcp', 'add', '--scope', 'user', NAME, '--', ...COMMAND]),
  codex: () => addWithCommand('Codex', 'codex', ['mcp', 'remove', NAME], ['mcp', 'add', NAME, '--', ...COMMAND]),
  gemini: () =>
    addWithCommand('Gemini CLI', 'gemini', ['mcp', 'remove', '--scope', 'user', NAME], ['mcp', 'add', '--scope', 'user', NAME, ...COMMAND]),
  cursor: () => addToFile('Cursor', join(homedir(), '.cursor/mcp.json'), 'Turn it on in Cursor under Settings, MCP.'),
};
