// OAuth 2.0 Client Credentials (and static Bearer token) authentication from
// environment variables, mirroring `scout-cli` and the Scout API docs.
//
// Supported environment variables:
//   - SCOUT_CLIENT_ID + SCOUT_CLIENT_SECRET (recommended for headless / CI)
//   - Optional SCOUT_TOKEN_URL (explicit OIDC token endpoint override)
//   - Optional SCOUT_AUTH_URL (Keycloak base URL, defaults to https://id.base14.io)
//   - Optional SCOUT_ACCOUNT_SLUG or SCOUT_ORG (realm override when endpoint is custom)
//   - Alternative: SCOUT_ACCESS_TOKEN (pre-minted bearer token)

import { isRecord } from './config.js';
import { isJwtExpired } from './identity.js';
import { parseScoutHost } from './site.js';

export const DEFAULT_AUTH_URL = 'https://id.base14.io';
const TOKEN_EXPIRY_SKEW_SECONDS = 30;

export type EnvironmentAuthConfig =
  | {
      kind: 'client_credentials';
      clientId: string;
      clientSecret: string;
      tokenUrl?: string;
      authUrl?: string;
      accountSlug?: string;
    }
  | {
      kind: 'access_token';
      accessToken: string;
    };

export const readEnvironmentAuth = (env: NodeJS.ProcessEnv = process.env): EnvironmentAuthConfig | undefined => {
  const clientId = env.SCOUT_CLIENT_ID?.trim();
  const clientSecret = env.SCOUT_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) {
    return {
      kind: 'client_credentials',
      clientId,
      clientSecret,
      ...(env.SCOUT_TOKEN_URL?.trim() ? { tokenUrl: env.SCOUT_TOKEN_URL.trim() } : {}),
      ...(env.SCOUT_AUTH_URL?.trim() ? { authUrl: env.SCOUT_AUTH_URL.trim().replace(/\/+$/, '') } : {}),
      ...(env.SCOUT_ACCOUNT_SLUG?.trim() || env.SCOUT_ORG?.trim()
        ? { accountSlug: (env.SCOUT_ACCOUNT_SLUG ?? env.SCOUT_ORG)!.trim() }
        : {}),
    };
  }
  const accessToken = env.SCOUT_ACCESS_TOKEN?.trim();
  if (accessToken) {
    return { kind: 'access_token', accessToken };
  }
  return undefined;
};

export interface TokenProvider {
  getToken(signal?: AbortSignal, forceRefresh?: boolean): Promise<string>;
  currentToken(): string | undefined;
}

const discoverTokenEndpoint = async (
  endpointUrl: string,
  config: Extract<EnvironmentAuthConfig, { kind: 'client_credentials' }>,
  orgHint: string | undefined,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string> => {
  if (config.tokenUrl) return config.tokenUrl;

  const parsed = new URL(endpointUrl);
  const resourceMetadataUrl = `${parsed.origin}/.well-known/oauth-protected-resource${parsed.pathname}`;
  try {
    const metaResp = await fetchFn(resourceMetadataUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (metaResp.ok) {
      const meta = (await metaResp.json()) as unknown;
      if (
        isRecord(meta) &&
        Array.isArray(meta.authorization_servers) &&
        typeof meta.authorization_servers[0] === 'string' &&
        meta.authorization_servers[0].trim()
      ) {
        const authServer = meta.authorization_servers[0].trim().replace(/\/+$/, '');
        try {
          const oidcResp = await fetchFn(`${authServer}/.well-known/openid-configuration`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal,
          });
          if (oidcResp.ok) {
            const oidc = (await oidcResp.json()) as unknown;
            if (isRecord(oidc) && typeof oidc.token_endpoint === 'string' && oidc.token_endpoint.trim()) {
              return oidc.token_endpoint.trim();
            }
          }
        } catch {
          // Fall back to standard Keycloak OIDC token path on the discovered realm.
        }
        return `${authServer}/protocol/openid-connect/token`;
      }
    }
  } catch {
    // Fall back to auth URL + realm slug below.
  }

  const realm = config.accountSlug ?? orgHint ?? parseScoutHost(parsed.hostname)?.org;
  if (!realm) {
    throw new Error(
      'Could not discover the Scout OAuth token endpoint. Set SCOUT_TOKEN_URL or SCOUT_ACCOUNT_SLUG before starting Pi.',
    );
  }
  const authBase = config.authUrl ?? DEFAULT_AUTH_URL;
  return `${authBase}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`;
};

export const createEnvironmentTokenProvider = (
  endpointUrl: string,
  config: EnvironmentAuthConfig,
  orgHint: string | undefined,
  fetchFn: typeof fetch = fetch,
): TokenProvider => {
  if (config.kind === 'access_token') {
    return {
      async getToken() {
        return config.accessToken;
      },
      currentToken: () => config.accessToken,
    };
  }

  let cachedToken: string | undefined;
  let expiresAtMs = 0;
  let resolvedTokenUrl: string | undefined;
  let inFlight: Promise<string> | undefined;

  const isFresh = (): boolean => {
    if (!cachedToken) return false;
    if (expiresAtMs > 0 && Date.now() >= expiresAtMs) return false;
    if (isJwtExpired(cachedToken, TOKEN_EXPIRY_SKEW_SECONDS)) return false;
    return true;
  };

  const fetchNewToken = async (signal?: AbortSignal): Promise<string> => {
    const tokenUrl =
      resolvedTokenUrl ?? (await discoverTokenEndpoint(endpointUrl, config, orgHint, fetchFn, signal));
    resolvedTokenUrl = tokenUrl;

    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
    });
    const resp = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal,
    });
    if (!resp.ok) {
      throw new Error(
        `Scout client credentials authentication failed (${String(resp.status)}). Check SCOUT_CLIENT_ID and SCOUT_CLIENT_SECRET.`,
      );
    }
    const raw = (await resp.json()) as unknown;
    if (!isRecord(raw) || typeof raw.access_token !== 'string' || !raw.access_token.trim()) {
      throw new Error('Scout token endpoint did not return an access_token.');
    }
    cachedToken = raw.access_token;
    const expiresIn = typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in) ? raw.expires_in : 300;
    expiresAtMs = Date.now() + Math.max(0, expiresIn - TOKEN_EXPIRY_SKEW_SECONDS) * 1000;
    return cachedToken;
  };

  return {
    async getToken(signal, forceRefresh = false) {
      if (!forceRefresh && isFresh()) return cachedToken!;
      if (forceRefresh) {
        cachedToken = undefined;
        expiresAtMs = 0;
      }
      inFlight ??= fetchNewToken(signal).finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    currentToken: () => cachedToken,
  };
};

export const createBearerFetch =
  (tokenProvider: TokenProvider, fetchFn: typeof fetch): typeof fetch =>
  async (input, init) => {
    let retried = false;
    for (;;) {
      const token = await tokenProvider.getToken(init?.signal ?? undefined, retried);
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${token}`);
      const response = await fetchFn(input, { ...init, headers });
      if (response.status !== 401 || retried) return response;
      await response.body?.cancel();
      retried = true;
    }
  };
