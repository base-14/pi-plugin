import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Connections } from '../connections.js';
import { startLoginCallback } from '../oauth-callback-server.js';
import { makeConnectionBuilder } from '../url.js';

const makeJwt = (payload: Record<string, unknown>): string => {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
};

describe('Interactive OAuth DCR + PKCE login and silent refresh (end-to-end)', () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let activeAccessToken: string;
  let refreshedAccessToken: string;
  let refreshCalls = 0;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'scout-pi-oauth-e2e-'));
    refreshCalls = 0;

    const createMcp = () => {
      const mcp = new McpServer({ name: 'scout-api', version: '0.1.0' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: 'list_services', description: 'List services', inputSchema: { type: 'object', properties: {} } }],
      }));
      return mcp;
    };

    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp/v1') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            resource: `${baseUrl}/mcp/v1`,
            authorization_servers: [`${baseUrl}/realms/acme`],
            bearer_methods_supported: ['header'],
            scopes_supported: ['profile', 'email', 'offline_access'],
          }),
        );
        return;
      }
      if (
        url.pathname === '/realms/acme/.well-known/openid-configuration' ||
        url.pathname === '/.well-known/oauth-authorization-server/realms/acme' ||
        url.pathname === '/.well-known/openid-configuration/realms/acme'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            issuer: `${baseUrl}/realms/acme`,
            authorization_endpoint: `${baseUrl}/realms/acme/protocol/openid-connect/auth`,
            token_endpoint: `${baseUrl}/realms/acme/protocol/openid-connect/token`,
            registration_endpoint: `${baseUrl}/realms/acme/clients-registrations/openid-connect`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
          }),
        );
        return;
      }
      if (url.pathname === '/realms/acme/clients-registrations/openid-connect' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { redirect_uris?: string[] };
        res.writeHead(201, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            client_id: 'dcr-client-123',
            redirect_uris: body.redirect_uris ?? [],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        );
        return;
      }
      if (url.pathname === '/realms/acme/protocol/openid-connect/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const grantType = params.get('grant_type');
        if (grantType === 'authorization_code') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              access_token: activeAccessToken,
              refresh_token: 'refresh-1',
              token_type: 'Bearer',
              expires_in: 300,
            }),
          );
          return;
        }
        if (grantType === 'refresh_token' && params.get('refresh_token') === 'refresh-1') {
          refreshCalls++;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              access_token: refreshedAccessToken,
              refresh_token: 'refresh-2',
              token_type: 'Bearer',
              expires_in: 300,
            }),
          );
          return;
        }
        res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      if (url.pathname === '/mcp/v1') {
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${activeAccessToken}` && auth !== `Bearer ${refreshedAccessToken}`) {
          res
            .writeHead(401, {
              'Content-Type': 'application/json',
              'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp/v1"`,
            })
            .end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) : undefined;
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const mcp = createMcp();
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        await transport.close();
        await mcp.close();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind OAuth test server');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    activeAccessToken = makeJwt({
      iss: `${baseUrl}/realms/acme`,
      sub: 'user-1',
      email: 'alice@acme.com',
      preferred_username: 'alice',
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    refreshedAccessToken = makeJwt({
      iss: `${baseUrl}/realms/acme`,
      sub: 'user-1',
      email: 'alice@acme.com',
      preferred_username: 'alice',
      exp: Math.floor(Date.now() / 1000) + 600,
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await rm(tempDir, { recursive: true, force: true });
  });

  it('completes browser PKCE+DCR sign-in, persists credentials, and silently refreshes expired tokens', async () => {
    const globalDir = join(tempDir, 'global');
    const connections = new Connections({
      cwd: tempDir,
      globalDir,
      mcpFile: 'scout.json',
      endpoint: makeConnectionBuilder({ clientId: 'test', version: '0.1.0' }),
      envAuth: undefined,
      login: (signal) =>
        startLoginCallback(signal, 0, async (authUrlString) => {
          // Simulate browser completing login and redirecting to our local callback URL.
          const authUrl = new URL(authUrlString);
          const redirectUri = authUrl.searchParams.get('redirect_uri');
          const state = authUrl.searchParams.get('state');
          expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
          expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
          const cb = new URL(redirectUri!);
          cb.searchParams.set('code', 'mock-auth-code');
          cb.searchParams.set('state', state!);
          const res = await fetch(cb.toString());
          expect(res.status).toBe(200);
        }),
    });

    await connections.initialize(undefined, true, tempDir);
    const profile = await connections.signIn(`${baseUrl}/mcp/v1`, 'oauth');
    expect(profile.auth.kind).toBe('oauth');
    expect(profile.identity).toEqual({
      realm: 'acme',
      issuer: `${baseUrl}/realms/acme`,
      email: 'alice@acme.com',
      username: 'alice',
    });
    await connections.close();

    // Expire the first access token so a new session must silently refresh using refresh_token.
    activeAccessToken = 'expired-token-no-longer-accepted';

    const session2 = new Connections({
      cwd: tempDir,
      globalDir,
      mcpFile: 'scout.json',
      endpoint: makeConnectionBuilder({ clientId: 'test', version: '0.1.0' }),
      envAuth: undefined,
    });
    await session2.initialize(undefined, true, tempDir);
    const checked = await session2.check();
    expect(checked.toolCount).toBe(1);
    expect(checked.identity.realm).toBe('acme');
    expect(refreshCalls).toBe(1);
    await session2.close();
  });
});
