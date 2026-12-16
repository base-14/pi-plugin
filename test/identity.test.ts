import { describe, expect, it } from 'vitest';
import {
  decodeJwtClaims,
  extractRealmFromIssuer,
  identityFromToken,
  isJwtExpired,
  sameIdentity,
} from '../identity.js';

const makeJwt = (payload: Record<string, unknown>): string => {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
};

describe('identity and JWT claim parsing', () => {
  it('extracts Keycloak realm from issuer URL', () => {
    expect(extractRealmFromIssuer('https://id.base14.io/realms/acme')).toBe('acme');
    expect(extractRealmFromIssuer('https://id.b14.dev/realms/acme/')).toBe('acme');
    expect(extractRealmFromIssuer('http://localhost:8081/auth/realms/dev-org')).toBe('dev-org');
    expect(extractRealmFromIssuer('https://id.base14.io/realms/')).toBeUndefined();
    expect(extractRealmFromIssuer('https://id.base14.io/other/acme')).toBeUndefined();
    expect(extractRealmFromIssuer('not-a-url')).toBeUndefined();
  });

  it('decodes user and service-account JWT claims', () => {
    const userJwt = makeJwt({
      iss: 'https://id.base14.io/realms/acme',
      sub: 'user-1',
      email: 'alice@acme.com',
      preferred_username: 'alice',
      exp: 1_900_000_000,
    });
    expect(decodeJwtClaims(userJwt)).toEqual({
      iss: 'https://id.base14.io/realms/acme',
      sub: 'user-1',
      email: 'alice@acme.com',
      preferred_username: 'alice',
      exp: 1_900_000_000,
    });
    expect(identityFromToken(userJwt, 'fallback')).toEqual({
      realm: 'acme',
      issuer: 'https://id.base14.io/realms/acme',
      email: 'alice@acme.com',
      username: 'alice',
    });

    const saJwt = makeJwt({
      iss: 'https://id.base14.io/realms/beta',
      sub: 'sa-1',
      client_id: 'scout-reader-1',
    });
    expect(identityFromToken(saJwt, 'fallback')).toEqual({
      realm: 'beta',
      issuer: 'https://id.base14.io/realms/beta',
      clientId: 'scout-reader-1',
    });
  });

  it('falls back cleanly when token is not a Keycloak JWT', () => {
    expect(identityFromToken('opaque-token', 'acme')).toEqual({ realm: 'acme' });
    expect(() => identityFromToken(undefined, '   ')).toThrow(/verifiable organization identity/i);
  });

  it('compares identities strictly on realm and issuer', () => {
    const a = { realm: 'acme', issuer: 'https://id.base14.io/realms/acme', email: 'a@acme.com' };
    const b = { realm: 'acme', issuer: 'https://id.base14.io/realms/acme', email: 'b@acme.com' };
    const otherRealm = { realm: 'beta', issuer: 'https://id.base14.io/realms/beta' };
    const otherIssuer = { realm: 'acme', issuer: 'https://id.b14.dev/realms/acme' };

    expect(sameIdentity(a, b)).toBe(true);
    expect(sameIdentity(a, otherRealm)).toBe(false);
    expect(sameIdentity(a, otherIssuer)).toBe(false);
  });

  it('checks JWT expiry with skew', () => {
    const nowMs = 1_700_000_000_000;
    const expired = makeJwt({ exp: 1_699_999_990 });
    const expiringSoon = makeJwt({ exp: 1_700_000_020 });
    const fresh = makeJwt({ exp: 1_700_000_120 });

    expect(isJwtExpired(expired, 30, nowMs)).toBe(true);
    expect(isJwtExpired(expiringSoon, 30, nowMs)).toBe(true);
    expect(isJwtExpired(fresh, 30, nowMs)).toBe(false);
    expect(isJwtExpired('opaque', 30, nowMs)).toBe(false);
  });
});
