import { describe, expect, it } from 'vitest';
import {
  buildScoutEndpoint,
  endpointHost,
  endpointStorageKey,
  isKnownScoutHost,
  isValidEndpoint,
  isValidOrgSlug,
  isValidRegionCode,
  normalizeEndpoint,
  parseScoutHost,
} from '../site.js';

describe('site and endpoint normalization', () => {
  it('validates org slugs and region codes', () => {
    expect(isValidOrgSlug('acme')).toBe(true);
    expect(isValidOrgSlug('my-org-123')).toBe(true);
    expect(isValidOrgSlug('-bad')).toBe(false);
    expect(isValidOrgSlug('bad/slug')).toBe(false);
    expect(isValidRegionCode('use1')).toBe(true);
    expect(isValidRegionCode('aps1')).toBe(true);
    expect(isValidRegionCode('as1')).toBe(true);
    expect(isValidRegionCode('bad_region')).toBe(false);
  });

  it('builds and parses official base14 Scout MCP endpoints', () => {
    const endpoint = buildScoutEndpoint('Acme', 'USE1');
    expect(endpoint).toBe('https://acme.api.use1-scout.base14.io/mcp/v1');
    expect(parseScoutHost('acme.api.use1-scout.base14.io')).toEqual({ org: 'acme', region: 'use1' });
    expect(parseScoutHost('acme.api.as1-scout.base14.io')).toEqual({ org: 'acme', region: 'as1' });
    expect(isKnownScoutHost('acme.api.aps1-scout.base14.io')).toBe(true);
    expect(isKnownScoutHost('evil.example.com')).toBe(false);
  });

  it('normalizes bare hostnames, full URLs, custom paths, and localhost', () => {
    expect(normalizeEndpoint('acme.api.euw1-scout.base14.io')).toEqual({
      endpoint: 'https://acme.api.euw1-scout.base14.io/mcp/v1',
      host: 'acme.api.euw1-scout.base14.io',
      hostname: 'acme.api.euw1-scout.base14.io',
      org: 'acme',
      region: 'euw1',
      isKnown: true,
    });

    expect(normalizeEndpoint('https://acme.api.use1-scout.base14.io/')).toMatchObject({
      endpoint: 'https://acme.api.use1-scout.base14.io/mcp/v1',
      isKnown: true,
    });

    expect(normalizeEndpoint('https://scout.internal.example.com/custom/mcp/v1/')).toEqual({
      endpoint: 'https://scout.internal.example.com/custom/mcp/v1',
      host: 'scout.internal.example.com',
      hostname: 'scout.internal.example.com',
      isKnown: false,
    });

    expect(normalizeEndpoint('http://localhost:8080')).toEqual({
      endpoint: 'http://localhost:8080/mcp/v1',
      host: 'localhost:8080',
      hostname: 'localhost',
      isKnown: false,
    });

    expect(normalizeEndpoint('127.0.0.1:9090/mcp/v1')).toEqual({
      endpoint: 'http://127.0.0.1:9090/mcp/v1',
      host: '127.0.0.1:9090',
      hostname: '127.0.0.1',
      isKnown: false,
    });
  });

  it('rejects insecure or malformed endpoints', () => {
    expect(normalizeEndpoint('')).toBeUndefined();
    expect(normalizeEndpoint('http://acme.api.use1-scout.base14.io/mcp/v1')).toBeUndefined();
    expect(normalizeEndpoint('https://user:pass@acme.api.use1-scout.base14.io/mcp/v1')).toBeUndefined();
    expect(normalizeEndpoint('https://acme.api.use1-scout.base14.io/mcp/v1?foo=bar')).toBeUndefined();
    expect(normalizeEndpoint('https://acme.api.use1-scout.base14.io/mcp/v1#frag')).toBeUndefined();
    expect(normalizeEndpoint('file:///etc/passwd')).toBeUndefined();
    expect(isValidEndpoint('https://acme.api.use1-scout.base14.io/mcp/v1')).toBe(true);
    expect(isValidEndpoint('https://acme.api.use1-scout.base14.io')).toBe(false);
  });

  it('derives host and safe storage keys', () => {
    expect(endpointHost('https://acme.api.use1-scout.base14.io/mcp/v1')).toBe('acme.api.use1-scout.base14.io');
    expect(endpointStorageKey('https://acme.api.use1-scout.base14.io/mcp/v1')).toBe('acme.api.use1-scout.base14.io');
    expect(endpointStorageKey('http://localhost:8080/mcp/v1')).toBe('localhost_8080');
  });
});
