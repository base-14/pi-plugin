// Base14 Scout region, hostname, and MCP endpoint resolution — pure, no I/O.

export const MCP_PATH = '/mcp/v1';

export interface ScoutRegion {
  readonly code: string;
  readonly label: string;
  readonly description: string;
}

export const KNOWN_REGIONS: readonly ScoutRegion[] = [
  { code: 'use1', label: 'US East (use1)', description: '<org>.api.use1-scout.base14.io' },
  { code: 'euw1', label: 'EU West (euw1)', description: '<org>.api.euw1-scout.base14.io' },
  { code: 'aps1', label: 'AP South (aps1)', description: '<org>.api.aps1-scout.base14.io' },
  { code: 'as1', label: 'Asia (as1)', description: '<org>.api.as1-scout.base14.io' },
];

const ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REGION_CODE_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const SCOUT_HOST_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.api\.([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)-scout\.base14\.io$/i;
const BARE_HOSTNAME_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/i;

export const isValidOrgSlug = (value: string): boolean => ORG_SLUG_RE.test(value.trim().toLowerCase());

export const isValidRegionCode = (value: string): boolean => REGION_CODE_RE.test(value.trim().toLowerCase());

export const isBareHostname = (value: string): boolean => BARE_HOSTNAME_RE.test(value);

export const isLoopbackHost = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
};

export const parseScoutHost = (hostname: string): { org: string; region: string } | undefined => {
  const match = SCOUT_HOST_RE.exec(hostname.trim().toLowerCase());
  if (!match) return undefined;
  return { org: match[1], region: match[2] };
};

export const isKnownScoutHost = (hostname: string): boolean => parseScoutHost(hostname) !== undefined;

export const buildScoutEndpoint = (org: string, region: string): string => {
  const normalizedOrg = org.trim().toLowerCase();
  const normalizedRegion = region.trim().toLowerCase();
  if (!isValidOrgSlug(normalizedOrg)) {
    throw new Error('Invalid organization slug. Use lowercase letters, digits, and hyphens.');
  }
  if (!isValidRegionCode(normalizedRegion)) {
    throw new Error('Invalid region code. Use lowercase letters, digits, and hyphens.');
  }
  return `https://${normalizedOrg}.api.${normalizedRegion}-scout.base14.io${MCP_PATH}`;
};

export interface ParsedEndpoint {
  endpoint: string;
  host: string;
  hostname: string;
  org?: string;
  region?: string;
  isKnown: boolean;
}

/**
 * Normalizes user input (bare hostname or full URL) into a canonical Scout MCP
 * endpoint URL. Appends `/mcp/v1` when no path is given. Requires HTTPS for
 * non-loopback hosts and rejects embedded credentials, queries, or fragments.
 */
export const normalizeEndpoint = (rawInput: string): ParsedEndpoint | undefined => {
  const trimmed = rawInput.trim();
  if (!trimmed) return undefined;

  let candidate: string;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    // Reject non-HTTP(S) schemes such as file:// or ftp://.
    return undefined;
  } else if (trimmed.includes(' ') || trimmed.includes('@')) {
    return undefined;
  } else {
    const firstSegment = trimmed.split('/')[0];
    const hostOnly = firstSegment.split(':')[0];
    if (!isLoopbackHost(hostOnly) && !isBareHostname(hostOnly)) return undefined;
    const scheme = isLoopbackHost(hostOnly) ? 'http' : 'https';
    candidate = `${scheme}://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.search || parsed.hash) return undefined;
  if (!parsed.hostname) return undefined;

  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:' && !loopback) return undefined;
  if (!loopback && !isBareHostname(parsed.hostname)) return undefined;

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = cleanPath === '' ? MCP_PATH : cleanPath;

  const scout = parseScoutHost(parsed.hostname);
  return {
    endpoint: parsed.toString(),
    host: parsed.host.toLowerCase(),
    hostname: parsed.hostname.toLowerCase(),
    ...(scout ? { org: scout.org, region: scout.region } : {}),
    isKnown: scout !== undefined,
  };
};

export const isValidEndpoint = (value: string): boolean => {
  const parsed = normalizeEndpoint(value);
  return parsed !== undefined && parsed.endpoint === value;
};

export const endpointHost = (endpoint: string): string => {
  try {
    return new URL(endpoint).host.toLowerCase();
  } catch {
    return endpoint;
  }
};

/** Safe single path segment derived from an endpoint host (for credential directory names). */
export const endpointStorageKey = (endpoint: string): string => {
  const parsed = new URL(endpoint);
  const host = parsed.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, '_');
  const key = parsed.port ? `${host}_${parsed.port}` : host;
  if (!key || key === '.' || key === '..' || key.includes('..') || key.includes('/') || key.includes('\\')) {
    throw new Error('Unsafe endpoint host for credential storage.');
  }
  return key;
};
