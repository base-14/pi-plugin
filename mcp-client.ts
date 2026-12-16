import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  createBearerFetch,
  createEnvironmentTokenProvider,
  type EnvironmentAuthConfig,
  type TokenProvider,
} from './client-credentials.js';
import { IdentityMismatch, SignInRequired } from './connection-errors.js';
import { identityFromToken, sameIdentity, type OrgIdentity } from './identity.js';
import type { LoginCallback } from './oauth-callback-server.js';
import { createSilentOAuthFetch, ProfileOAuthProvider } from './oauth-provider.js';
import type { CredentialStore } from './oauth-store.js';
import { endpointHost, parseScoutHost } from './site.js';
import type { McpConnectionConfig } from './url.js';

export type ConnectionAuth =
  | { kind: 'oauth'; store: CredentialStore; login?: LoginCallback }
  | { kind: 'client_credentials'; env: EnvironmentAuthConfig; orgHint?: string };

export type ConnectionClient = {
  readonly authMode: 'oauth' | 'client_credentials';
  identity(signal?: AbortSignal): Promise<OrgIdentity>;
  listTools(signal?: AbortSignal): Promise<Tool[]>;
  instructions(signal?: AbortSignal): Promise<string | undefined>;
  callTool(name: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<CallToolResult>;
  close(): Promise<void>;
};

export const createConnectionClient = (
  { url, headers, version }: McpConnectionConfig,
  auth: ConnectionAuth,
  expected?: OrgIdentity,
  validate?: () => Promise<void>,
  fetchImpl: typeof fetch = fetch,
): ConnectionClient => {
  let client: Client | undefined;
  let identity: OrgIdentity | undefined;
  let connecting: Promise<Client> | undefined;
  let closed = false;
  const lifecycle = new AbortController();

  const assertOpen = () => {
    if (closed) throw new Error('Scout connection closed.');
  };

  const fetchWithSignal: typeof fetch = (input, init) =>
    fetchImpl(input, {
      ...init,
      signal: AbortSignal.any([
        lifecycle.signal,
        ...(init?.signal ? [init.signal] : []),
        ...(auth.kind === 'oauth' && auth.login?.signal ? [auth.login.signal] : []),
      ]),
    });

  const tokenProvider: TokenProvider | undefined =
    auth.kind === 'client_credentials'
      ? createEnvironmentTokenProvider(url, auth.env, auth.orgHint, fetchWithSignal)
      : undefined;

  const fallbackRealm = (): string => {
    if (auth.kind === 'client_credentials' && auth.orgHint) return auth.orgHint;
    const host = endpointHost(url);
    return parseScoutHost(host.split(':')[0])?.org ?? host;
  };

  const readCurrentIdentity = async (): Promise<OrgIdentity> => {
    const accessToken =
      auth.kind === 'oauth' ? (await auth.store.read()).tokens?.access_token : tokenProvider?.currentToken();
    return identityFromToken(accessToken, fallbackRealm());
  };

  const transport = () =>
    new StreamableHTTPClientTransport(new URL(url), {
      authProvider: auth.kind === 'oauth' && auth.login ? new ProfileOAuthProvider(auth.store, auth.login) : undefined,
      requestInit: { headers: { ...headers } },
      fetch:
        auth.kind === 'oauth' && !auth.login
          ? createSilentOAuthFetch(url, auth.store, fetchWithSignal)
          : auth.kind === 'client_credentials' && tokenProvider
            ? createBearerFetch(tokenProvider, fetchWithSignal)
            : fetchWithSignal,
    });

  const connect = async (signal?: AbortSignal): Promise<Client> => {
    signal?.throwIfAborted();
    assertOpen();
    const next = new Client({ name: 'base14-scout-pi-plugin', version });
    let wire = transport();
    const abort = () => void wire.close().catch(() => undefined);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      try {
        await next.connect(wire, { signal });
      } catch (error) {
        if (!(error instanceof UnauthorizedError) || auth.kind !== 'oauth' || !auth.login) throw error;
        const code = await auth.login.code;
        signal?.throwIfAborted();
        await wire.finishAuth(code);
        await wire.close();
        wire = transport();
        await next.connect(wire, { signal });
      }
      // Verify the server accepts our credentials for MCP calls (JWT + OPA check).
      await next.listTools({}, { signal });
      const actual = await readCurrentIdentity();
      if (expected && !sameIdentity(actual, expected)) throw new IdentityMismatch();
      assertOpen();
      identity = actual;
      client = next;
      return next;
    } catch (error) {
      await next.close().catch(() => undefined);
      await wire.close().catch(() => undefined);
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  };

  const ensure = async (signal?: AbortSignal): Promise<Client> => {
    assertOpen();
    if (client) return client;
    connecting ??= connect(signal).finally(() => {
      connecting = undefined;
    });
    return connecting;
  };

  const run = async <T>(operation: (current: Client) => Promise<T>, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted();
    await validate?.();
    if (auth.kind === 'oauth' && !auth.login && !(await auth.store.read()).tokens) {
      throw new SignInRequired();
    }
    return operation(await ensure(signal));
  };

  return {
    authMode: auth.kind,
    identity: (signal) =>
      run(async () => {
        const latest = await readCurrentIdentity();
        if (expected && !sameIdentity(latest, expected)) throw new IdentityMismatch();
        identity = latest;
        return identity;
      }, signal),
    listTools: (signal) =>
      run(async (current) => {
        const tools: Tool[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (;;) {
          const page = await current.listTools(cursor ? { cursor } : {}, { signal });
          tools.push(...page.tools);
          if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
        }
        return tools;
      }, signal),
    instructions: (signal) => run(async (current) => current.getInstructions(), signal),
    callTool: (name, args, signal) =>
      run(
        async (current) =>
          (await current.callTool({ name, arguments: args ?? {} }, undefined, { signal })) as CallToolResult,
        signal,
      ),
    async close() {
      closed = true;
      lifecycle.abort();
      await client?.close();
      client = undefined;
      identity = undefined;
    },
  };
};

export type AuthMode = 'oauth' | 'client_credentials';
export type McpCallToolArgs = Record<string, unknown> | undefined;
export type McpClient = Omit<ConnectionClient, 'identity' | 'instructions'>;
