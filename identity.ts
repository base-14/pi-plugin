// JWT claim inspection and Scout organization identity verification.
// Note: Scout API cryptographically verifies every JWT signature against
// Keycloak JWKS; this module extracts unverified claims locally for org
// binding, display, and expiry checks.

export type OrgIdentity = {
  realm: string;
  issuer?: string;
  email?: string;
  username?: string;
  clientId?: string;
};

export type JwtClaims = {
  iss?: string;
  sub?: string;
  exp?: number;
  email?: string;
  preferred_username?: string;
  client_id?: string;
  azp?: string;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Extracts the Keycloak realm name from an issuer URL (`.../realms/<realm>`). */
export const extractRealmFromIssuer = (issuer: string): string | undefined => {
  try {
    const parsed = new URL(issuer);
    const trimmed = parsed.pathname.replace(/\/+$/, '');
    const marker = '/realms/';
    const idx = trimmed.lastIndexOf(marker);
    if (idx === -1) return undefined;
    const realm = trimmed.slice(idx + marker.length);
    if (!realm || realm.includes('/')) return undefined;
    return realm;
  } catch {
    return undefined;
  }
};

/** Decodes the JSON payload of a JWT without validating its signature. */
export const decodeJwtClaims = (token: string): JwtClaims | undefined => {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const raw = JSON.parse(json) as unknown;
    if (!isPlainObject(raw)) return undefined;
    return {
      ...(nonempty(raw.iss) ? { iss: raw.iss } : {}),
      ...(nonempty(raw.sub) ? { sub: raw.sub } : {}),
      ...(typeof raw.exp === 'number' && Number.isFinite(raw.exp) ? { exp: raw.exp } : {}),
      ...(nonempty(raw.email) ? { email: raw.email } : {}),
      ...(nonempty(raw.preferred_username) ? { preferred_username: raw.preferred_username } : {}),
      ...(nonempty(raw.client_id) ? { client_id: raw.client_id } : {}),
      ...(nonempty(raw.azp) ? { azp: raw.azp } : {}),
    };
  } catch {
    return undefined;
  }
};

/** Builds an OrgIdentity from an access token, falling back to an explicit realm/host if non-JWT. */
export const identityFromToken = (accessToken: string | undefined, fallbackRealm: string): OrgIdentity => {
  const claims = accessToken ? decodeJwtClaims(accessToken) : undefined;
  const realmFromIss = claims?.iss ? extractRealmFromIssuer(claims.iss) : undefined;
  if (claims && realmFromIss) {
    return {
      realm: realmFromIss,
      issuer: claims.iss,
      ...(claims.email ? { email: claims.email } : {}),
      ...(claims.preferred_username ? { username: claims.preferred_username } : {}),
      ...(claims.client_id ? { clientId: claims.client_id } : {}),
    };
  }
  const cleanFallback = fallbackRealm.trim();
  if (!cleanFallback) {
    throw new Error('Scout did not return a verifiable organization identity.');
  }
  return { realm: cleanFallback };
};

export const sameIdentity = (a: OrgIdentity, b: OrgIdentity): boolean => {
  if (a.realm !== b.realm) return false;
  if (a.issuer && b.issuer) return a.issuer === b.issuer;
  return true;
};

/** Whether a JWT access token is expired (or within `skewSeconds` of expiry). */
export const isJwtExpired = (token: string, skewSeconds = 30, nowMs: number = Date.now()): boolean => {
  const claims = decodeJwtClaims(token);
  if (claims?.exp === undefined) return false;
  return claims.exp <= Math.floor(nowMs / 1000) + skewSeconds;
};
