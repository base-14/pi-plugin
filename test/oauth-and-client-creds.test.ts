import { createServer, type RequestListener, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBearerFetch,
  createEnvironmentTokenProvider,
  readEnvironmentAuth,
} from '../client-credentials.js';
import { SignInRequired } from '../connection-errors.js';
import { callbackPort, startLoginCallback } from '../oauth-callback-server.js';
import { createSilentOAuthFetch } from '../oauth-provider.js';
import type { Credentials, CredentialStore } from '../oauth-store.js';

const startHttpServer = async (handler: RequestListener): Promise<{ server: Server; url: string }> => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server failed to bind');
  return { server, url: `http://127.0.0.1:${String(address.port)}` };
};

const closeHttpServer = (server: Server | undefined): Promise<void> =>
  server
    ? new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      })
    : Promise.resolve();

const makeJwt = (payload: Record<string, unknown>): string => {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
};

describe('OAuth callback server', () => {
  it('validates SCOUT_OAUTH_CALLBACK_PORT', () => {
    expect(callbackPort({})).toBe(19877);
    expect(callbackPort({ SCOUT_OAUTH_CALLBACK_PORT: '21234' })).toBe(21234);
    expect(() => callbackPort({ SCOUT_OAUTH_CALLBACK_PORT: '99999' })).toThrow(/Invalid SCOUT_OAUTH_CALLBACK_PORT/);
  });

  it('captures authorization code and rejects mismatched state or OAuth error', async () => {
    const attempt = await startLoginCallback(undefined, 0, async () => undefined);
    try {
      const badState = await fetch(`${attempt.redirectUrl}?code=abc&state=wrong`);
      expect(badState.status).toBe(400);

      const notFound = await fetch(attempt.redirectUrl.replace('/callback', '/other'));
      expect(notFound.status).toBe(404);

      const ok = await fetch(`${attempt.redirectUrl}?code=good-code&state=${attempt.state}`);
      expect(ok.status).toBe(200);
      expect(await attempt.code).toBe('good-code');
    } finally {
      await attempt.close();
    }
  });

  it('aborts cleanly on signal cancellation', async () => {
    const controller = new AbortController();
    const attempt = await startLoginCallback(controller.signal, 0, async () => undefined);
    controller.abort();
    await expect(attempt.code).rejects.toThrow(/cancelled/i);
    await attempt.close();
  });
});

describe('environment client credentials and silent OAuth fetch', () => {
  let server: Server | undefined;

  afterEach(async () => {
    await closeHttpServer(server);
    server = undefined;
  });

  it('reads environment auth variables', () => {
    expect(readEnvironmentAuth({})).toBeUndefined();
    expect(
      readEnvironmentAuth({
        SCOUT_CLIENT_ID: 'cid',
        SCOUT_CLIENT_SECRET: 'csec',
        SCOUT_AUTH_URL: 'https://id.b14.dev/',
      }),
    ).toEqual({
      kind: 'client_credentials',
      clientId: 'cid',
      clientSecret: 'csec',
      authUrl: 'https://id.b14.dev',
    });
    expect(readEnvironmentAuth({ SCOUT_ACCESS_TOKEN: 'static-tok' })).toEqual({
      kind: 'access_token',
      accessToken: 'static-tok',
    });
  });

  it('discovers OIDC token endpoint via RFC 9728 metadata, caches tokens, and refreshes on 401', async () => {
    let tokenCalls = 0;
    let resourceCalls = 0;
    const validToken1 = makeJwt({
      iss: 'http://127.0.0.1/realms/acme',
      sub: 'sa',
      client_id: 'cid',
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    const validToken2 = makeJwt({
      iss: 'http://127.0.0.1/realms/acme',
      sub: 'sa',
      client_id: 'cid',
      exp: Math.floor(Date.now() / 1000) + 600,
    });

    const started = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp/v1') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            resource: `${started.url}/mcp/v1`,
            authorization_servers: [`${started.url}/realms/acme`],
          }),
        );
        return;
      }
      if (url.pathname === '/realms/acme/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            issuer: `${started.url}/realms/acme`,
            token_endpoint: `${started.url}/realms/acme/protocol/openid-connect/token`,
          }),
        );
        return;
      }
      if (url.pathname === '/realms/acme/protocol/openid-connect/token') {
        tokenCalls++;
        const tok = tokenCalls === 1 ? validToken1 : validToken2;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ access_token: tok, token_type: 'Bearer', expires_in: 600 }),
        );
        return;
      }
      if (url.pathname === '/mcp/v1') {
        resourceCalls++;
        if (resourceCalls === 1) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ auth: req.headers.authorization }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    server = started.server;

    const provider = createEnvironmentTokenProvider(
      `${started.url}/mcp/v1`,
      { kind: 'client_credentials', clientId: 'cid', clientSecret: 'csec' },
      'acme',
    );
    const bearerFetch = createBearerFetch(provider, fetch);
    const resp = await bearerFetch(`${started.url}/mcp/v1`, { method: 'POST' });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ auth: `Bearer ${validToken2}` });
    expect(tokenCalls).toBe(2);
    expect(provider.currentToken()).toBe(validToken2);

    // Subsequent call uses cached token without hitting token endpoint again.
    const resp2 = await bearerFetch(`${started.url}/mcp/v1`, { method: 'POST' });
    expect(resp2.status).toBe(200);
    expect(tokenCalls).toBe(2);
  });

  it('reuses tokens rotated concurrently by another session in createSilentOAuthFetch', async () => {
    let creds: Credentials = {
      client: { client_id: 'c1' },
      tokens: { access_token: 'old-token', token_type: 'Bearer', refresh_token: 'r1' },
    };
    const store: CredentialStore = {
      read: async () => creds,
      write: async (next) => {
        creds = next;
      },
      clear: async () => {
        creds = {};
      },
      lock: async (run) => {
        // Simulate another Pi process rotating tokens while we waited for the lock.
        creds = {
          client: { client_id: 'c1' },
          tokens: { access_token: 'rotated-token', token_type: 'Bearer', refresh_token: 'r2' },
        };
        return run();
      },
    };

    const seenAuth: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const authHeader = new Headers(init?.headers).get('Authorization') ?? '';
      seenAuth.push(authHeader);
      if (authHeader === 'Bearer old-token') {
        return new Response('', { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const silentFetch = createSilentOAuthFetch('https://acme.api.use1-scout.base14.io/mcp/v1', store, mockFetch);
    const response = await silentFetch('https://acme.api.use1-scout.base14.io/mcp/v1');
    expect(response.status).toBe(200);
    expect(seenAuth).toEqual(['Bearer old-token', 'Bearer rotated-token']);

    creds = {};
    await expect(silentFetch('https://acme.api.use1-scout.base14.io/mcp/v1')).rejects.toBeInstanceOf(SignInRequired);
  });
});
