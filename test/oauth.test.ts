import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Config } from '../src/config.ts';
import { startHttp } from '../src/http.ts';
import { signedIn, signOutAll } from '../src/oauth.ts';
import { Store } from '../src/store.ts';

const TOKEN = 'secret-token-for-tests-0123456789abcdef';
const PUBLIC = 'https://my-mac.example.ts.net';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-oauth-'));
  const connections = join(dir, 'connections.json');
  const config: Config = {
    source: 'exports', macDatabase: '', macHistoryDays: null, remindAfterHours: 3, inbox: dir, me: [], exclude: [], only: [],
    remoteHistoryDays: 90, dateOrder: 'DMY', port: 8787, publicUrl: PUBLIC, signInHosts: ['claude.ai'], token: TOKEN,
  };
  const store = new Store(config, ':memory:');
  const start = async (token = TOKEN) => {
    const http = await startHttp(store, token, 0, { publicUrl: PUBLIC, signInHosts: ['claude.ai'], connections });
    const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    t.after(() => http.close());
    return base;
  };
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { connections, start };
}

const register = (base: string, uri: string) =>
  fetch(`${base}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [uri], client_name: 'Test <b>app</b>', token_endpoint_auth_method: 'none' }),
  });
const form = (base: string, path: string, body: Record<string, string>) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body) });
const canRead = async (base: string, token: string) =>
  (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).status === 200;

async function signIn(base: string) {
  const { client_id } = (await (await register(base, CALLBACK)).json()) as { client_id: string };
  const code_verifier = randomBytes(32).toString('base64url');
  const ask = {
    client_id, redirect_uri: CALLBACK, response_type: 'code', code_challenge_method: 'S256', state: 'st&ate',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'), resource: `${PUBLIC}/mcp`,
  };
  const back = await form(base, '/authorize', { ...ask, password: TOKEN });
  const location = new URL(back.headers.get('location')!);
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.equal(location.searchParams.get('state'), 'st&ate');
  const exchange = { grant_type: 'authorization_code', client_id, code: location.searchParams.get('code')!, code_verifier, redirect_uri: CALLBACK };
  return { client_id, ask, exchange };
}
type Tokens = { access_token: string; refresh_token: string };

test('tells apps where to sign in, and shows nothing without it', async (t) => {
  const base = await (await setup(t)).start();
  const refused = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(refused.status, 401);
  assert.match(refused.headers.get('www-authenticate')!, /resource_metadata="https:\/\/my-mac\.example\.ts\.net\/\.well-known\/oauth-protected-resource\/mcp"/);
  const resource = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, unknown>;
  assert.equal(resource.resource, `${PUBLIC}/mcp`);
  const server = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
  assert.equal(server.registration_endpoint, `${PUBLIC}/register`);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
});

test('only known sites can register', async (t) => {
  const base = await (await setup(t)).start();
  assert.equal((await register(base, 'https://evil.example/callback')).status, 400);
  assert.equal((await register(base, 'http://claude.ai/callback')).status, 400);
  assert.equal((await register(base, 'http://localhost:3118/callback')).status, 201);
});

test('sign in, read, refresh, and survive a restart', async (t) => {
  const { connections, start } = await setup(t);
  const base = await start();
  const { client_id, ask, exchange } = await signIn(base);

  const page = await fetch(`${base}/authorize?${new URLSearchParams(ask)}`);
  const html = await page.text();
  assert.match(html, /<strong>claude\.ai<\/strong>/);
  assert.match(html, /value="st&amp;ate"/);
  assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  const wrong = await form(base, '/authorize', { ...ask, password: 'nope' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers.get('location'), null);

  assert.equal((await form(base, '/token', { ...exchange, code_verifier: 'x'.repeat(43) })).status, 400);
  const tokens = (await (await form(base, '/token', exchange)).json()) as Tokens;
  assert.equal((await form(base, '/token', exchange)).status, 400, 'a code works once');
  assert.ok(await canRead(base, tokens.access_token));
  assert.equal(await canRead(base, tokens.refresh_token), false);
  assert.ok(await canRead(base, TOKEN));

  const file = readFileSync(connections, 'utf8');
  for (const x of [tokens.access_token, tokens.refresh_token, TOKEN]) assert.ok(!file.includes(x));

  const again = await start();
  const fresh = (await (await form(again, '/token', { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token })).json()) as Tokens;
  assert.ok(await canRead(again, fresh.access_token));
  assert.equal(signedIn(connections).length, 1);
});

test('signing out, or changing the token, disconnects every app', async (t) => {
  const { connections, start } = await setup(t);
  const base = await start();
  const { exchange } = await signIn(base);
  const { access_token } = (await (await form(base, '/token', exchange)).json()) as Tokens;
  const changed = await start('another-token-for-tests-0123456789abcdef');
  assert.equal(await canRead(changed, access_token), false);
  assert.ok(await canRead(base, access_token));
  signOutAll(connections);
  assert.equal(await canRead(base, access_token), false);
});
