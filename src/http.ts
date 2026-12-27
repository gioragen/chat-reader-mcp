import type { Server } from 'node:http';
import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { same, SCOPE, SignIn } from './oauth.ts';
import { createServer } from './server.ts';
import type { Store } from './store.ts';

/** For apps that need a sign-in page: the public address, who may use it, and where sign-ins are kept. */
export interface Web {
  publicUrl: string;
  signInHosts: string[];
  connections: string;
}

/** MCP over HTTP. Messages need the token or a sign-in made with it, and it only listens on this computer. */
export function startHttp(store: Store, token: string, port: number, web?: Web): Promise<Server> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback'); // the tunnel runs on this computer

  let signIn: SignIn | undefined;
  let resourceMetadataUrl: string | undefined;
  if (web) {
    const issuerUrl = new URL(web.publicUrl);
    const resourceServerUrl = new URL('/mcp', issuerUrl);
    signIn = new SignIn(token, web.signInHosts, web.publicUrl, web.connections);
    resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);
    app.use(mcpAuthRouter({
      provider: signIn, issuerUrl, resourceServerUrl, scopesSupported: [SCOPE], resourceName: 'WhatsApp reader',
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }));
  }

  const verifyAccessToken = async (given: string) => {
    if (same(given, token)) return { token: given, clientId: 'token', scopes: [SCOPE], expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    if (signIn) return signIn.verifyAccessToken(given);
    throw new InvalidTokenError('Wrong token.');
  };
  app.use('/mcp', requireBearerAuth({ verifier: { verifyAccessToken }, ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}) }));

  app.post('/mcp', async (req, res) => {
    // Stateless: a fresh server per request, so restarts never break a connected client.
    const server = createServer(store);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport as Parameters<typeof server.connect>[0]);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    }
  });
  app.all('/mcp', (_req, res) => void res.status(405).set('Allow', 'POST').json({ error: 'method not allowed' }));
  app.use((_req, res) => void res.status(404).json({ error: 'not found' }));

  return new Promise((resolve, reject) => {
    const http = app.listen(port, '127.0.0.1', (e?: Error) => (e ? reject(e) : resolve(http)));
  });
}
