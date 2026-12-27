import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

export const SCOPE = 'read';
const CODE_MS = 5 * 60_000;
const ACCESS_MS = 60 * 60_000;
const REFRESH_MS = 90 * 86_400_000;
/** An old refresh token keeps working this long, in case the answer with the new one got lost. */
const GRACE_MS = 60_000;
const MAX_WAITING = 200;

const digest = (s: string) => createHash('sha256').update(s).digest();
const hash = (s: string) => digest(s).toString('hex');
const secret = () => randomBytes(32).toString('base64url');
export const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

interface Grant {
  clientId: string;
  kind: 'access' | 'refresh';
  expires: number;
}
interface Saved {
  /** Which main token these belong to. Changing the token disconnects every app. */
  owner: string;
  clients: Record<string, OAuthClientInformationFull>;
  /** By hash, so the file alone does not open anything. */
  grants: Record<string, Grant>;
}
interface Code {
  clientId: string;
  challenge: string;
  redirectUri: string;
  expires: number;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function signInPage(client: OAuthClientInformationFull, p: AuthorizationParams, wrong: boolean): string {
  const fields: Record<string, string | undefined> = {
    client_id: client.client_id, redirect_uri: p.redirectUri, response_type: 'code', code_challenge: p.codeChallenge,
    code_challenge_method: 'S256', state: p.state, scope: p.scopes?.join(' ') || undefined, resource: p.resource?.href,
  };
  const hidden = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v!)}">`)
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to your WhatsApp chats</title>
<style>
:root { color-scheme: light dark }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 12vh auto; padding: 0 1rem }
input, button { font: inherit; width: 100%; box-sizing: border-box; padding: .6rem; margin-top: .5rem }
.wrong { color: #c62828 }
</style></head><body>
<h1>Let an app read your chats?</h1>
<p><strong>${esc(new URL(p.redirectUri).hostname)}</strong> will be able to read your recent WhatsApp messages. It cannot send any.</p>
<p>Only continue if you started this yourself.</p>
<form method="post" action="/authorize">
${hidden}
<label for="password">Token (run <code>node src/cli.ts token</code> on the computer with your chats)</label>
<input id="password" name="password" type="password" autocomplete="off" required autofocus>
${wrong ? '<p class="wrong" role="alert">That is not the token. Copy it again.</p>' : ''}
<button>Allow reading</button>
</form></body></html>`;
}

/** Signs apps in with the token, for apps that need a sign-in page and cannot be given the token directly. */
export class SignIn implements OAuthServerProvider {
  /** Registered but not signed in. Anyone can register, so these never reach the disk. */
  private waiting = new Map<string, OAuthClientInformationFull>();
  private codes = new Map<string, Code>();
  private token: string;
  private hosts: string[];
  private origin: string;
  private path: string;

  constructor(token: string, hosts: string[], publicUrl: string, path: string) {
    this.token = token;
    this.hosts = hosts;
    this.origin = new URL(publicUrl).origin;
    this.path = path;
  }

  // Read each time, so disconnecting from the command line works while the service runs.
  private load(): Saved {
    const owner = hash(this.token);
    const empty: Saved = { owner, clients: {}, grants: {} };
    if (!existsSync(this.path)) return empty;
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8')) as Saved;
      return saved.owner === owner && saved.clients && saved.grants ? saved : empty;
    } catch {
      return empty; // damaged: apps have to sign in again
    }
  }

  private save(s: Saved): void {
    const now = Date.now();
    s.grants = Object.fromEntries(Object.entries(s.grants).filter(([, g]) => g.expires > now));
    const used = new Set(Object.values(s.grants).map((g) => g.clientId));
    s.clients = Object.fromEntries(Object.entries(s.clients).filter(([id]) => used.has(id)));
    writeFileSync(`${this.path}.tmp`, JSON.stringify(s), { mode: 0o600 });
    renameSync(`${this.path}.tmp`, this.path);
  }

  private trusted(uri: string): boolean {
    const { protocol, hostname } = new URL(uri);
    if (['localhost', '127.0.0.1', '[::1]'].includes(hostname)) return protocol === 'http:' || protocol === 'https:';
    return protocol === 'https:' && this.hosts.includes(hostname);
  }

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (id) => this.waiting.get(id) ?? this.load().clients[id],
    registerClient: (c) => {
      const client = c as OAuthClientInformationFull;
      const stranger = client.redirect_uris.find((u) => !this.trusted(u));
      if (stranger) {
        throw new InvalidClientMetadataError(`${new URL(stranger).host} is not in "signInHosts" in the whatsapp-reader settings.`);
      }
      while (this.waiting.size >= MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value!);
      this.waiting.set(client.client_id, client);
      return client;
    },
  };

  async authorize(client: OAuthClientInformationFull, p: AuthorizationParams, res: Response): Promise<void> {
    if (p.resource && p.resource.origin !== this.origin) throw new InvalidTargetError('This is a different server.');
    const given: unknown = res.req.method === 'POST' ? res.req.body?.password : undefined;
    if (typeof given !== 'string' || !same(given.trim(), this.token)) {
      res
        .status(given === undefined ? 200 : 403)
        .set({
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
          'Referrer-Policy': 'no-referrer',
        })
        .type('html')
        .send(signInPage(client, p, given !== undefined));
      return;
    }
    const now = Date.now();
    for (const [k, c] of this.codes) if (c.expires < now) this.codes.delete(k);
    const code = secret();
    this.codes.set(hash(code), { clientId: client.client_id, challenge: p.codeChallenge, redirectUri: p.redirectUri, expires: now + CODE_MS });
    const back = new URL(p.redirectUri);
    back.searchParams.set('code', code);
    if (p.state !== undefined) back.searchParams.set('state', p.state);
    res.redirect(302, back.href);
  }

  private code(client: OAuthClientInformationFull, code: string): Code {
    const c = this.codes.get(hash(code));
    if (!c || c.clientId !== client.client_id || c.expires < Date.now()) throw new InvalidGrantError('This code is not valid any more.');
    return c;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.code(client, code).challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string): Promise<OAuthTokens> {
    const c = this.code(client, code);
    this.codes.delete(hash(code));
    if (redirectUri !== undefined && redirectUri !== c.redirectUri) throw new InvalidGrantError('The redirect address changed.');
    const s = this.load();
    s.clients[client.client_id] = client;
    const tokens = this.issue(s, client.client_id);
    this.waiting.delete(client.client_id);
    return tokens;
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const s = this.load();
    const g = s.grants[hash(refreshToken)];
    if (!g || g.kind !== 'refresh' || g.clientId !== client.client_id || g.expires < Date.now()) {
      throw new InvalidGrantError('Sign in again.');
    }
    g.expires = Math.min(g.expires, Date.now() + GRACE_MS);
    return this.issue(s, client.client_id);
  }

  private issue(s: Saved, clientId: string): OAuthTokens {
    const [access, refresh] = [secret(), secret()];
    s.grants[hash(access)] = { clientId, kind: 'access', expires: Date.now() + ACCESS_MS };
    s.grants[hash(refresh)] = { clientId, kind: 'refresh', expires: Date.now() + REFRESH_MS };
    this.save(s);
    return { access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: ACCESS_MS / 1000, scope: SCOPE };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const g = this.load().grants[hash(token)];
    if (!g || g.kind !== 'access' || g.expires < Date.now()) throw new InvalidTokenError('Not signed in.');
    return { token, clientId: g.clientId, scopes: [SCOPE], expiresAt: Math.floor(g.expires / 1000) };
  }

  /** Disconnects the app, whichever of its tokens it hands back. */
  async revokeToken(client: OAuthClientInformationFull, request: { token: string }): Promise<void> {
    const s = this.load();
    if (s.grants[hash(request.token)]?.clientId !== client.client_id) return;
    for (const [k, g] of Object.entries(s.grants)) if (g.clientId === client.client_id) delete s.grants[k];
    this.save(s);
  }
}

/** Apps that are signed in, by where they send you back to. */
export function signedIn(path: string): string[] {
  if (!existsSync(path)) return [];
  const { clients } = JSON.parse(readFileSync(path, 'utf8')) as Saved;
  return Object.values(clients).map((c) => `${c.client_name ?? 'Unnamed app'} (${new URL(c.redirect_uris[0]!).hostname})`);
}

export const signOutAll = (path: string) => rmSync(path, { force: true });
