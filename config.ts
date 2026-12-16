import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OrgIdentity } from './identity.js';
import { isMissing, readPrivateJson, withStoreLock, writePrivateJson } from './private-store.js';
import { endpointHost, isValidEndpoint, isValidOrgSlug, isValidRegionCode } from './site.js';

export type ScoutTier = 'production' | 'staging';
export type ProfileAuth = { kind: 'oauth'; store: string } | { kind: 'client_credentials' };

export type Profile = {
  id: string;
  endpoint: string;
  org?: string;
  region?: string;
  label?: string;
  defaultTier?: ScoutTier;
  auth: ProfileAuth;
  identity?: OrgIdentity;
};

export type ProfileRegistry = {
  version: 1;
  profiles: Profile[];
  defaultProfileId?: string;
};

export type ProjectSelection = {
  profileId: string;
  defaultTier?: ScoutTier;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export const isScoutTier = (value: unknown): value is ScoutTier => value === 'production' || value === 'staging';

export const profileLabel = (profile: Profile): string =>
  (profile.label ?? profile.org ?? profile.identity?.realm ?? endpointHost(profile.endpoint)).replace(
    /[\u0000-\u001f\u007f-\u009f]/g,
    '',
  );

export const profileSubtitle = (profile: Profile): string => {
  const host = endpointHost(profile.endpoint);
  if (profile.region && profile.org) return `${profile.org} · ${profile.region} · ${host}`;
  return host;
};

export const parseRegistry = (raw: unknown): ProfileRegistry => {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.profiles)) {
    throw new Error('Invalid Scout profile configuration.');
  }
  const ids = new Set<string>();
  for (const entry of raw.profiles as unknown[]) {
    if (
      !isRecord(entry) ||
      !isUuid(entry.id) ||
      ids.has(entry.id) ||
      !nonempty(entry.endpoint) ||
      !isValidEndpoint(entry.endpoint) ||
      (entry.org !== undefined && (!nonempty(entry.org) || !isValidOrgSlug(entry.org))) ||
      (entry.region !== undefined && (!nonempty(entry.region) || !isValidRegionCode(entry.region))) ||
      (entry.label !== undefined && (!nonempty(entry.label) || entry.label.length > 100)) ||
      (entry.defaultTier !== undefined && !isScoutTier(entry.defaultTier)) ||
      !isRecord(entry.auth)
    ) {
      throw new Error('Invalid Scout profile.');
    }
    if (
      entry.auth.kind !== 'client_credentials' &&
      !(entry.auth.kind === 'oauth' && isUuid(entry.auth.store))
    ) {
      throw new Error('Invalid Scout profile authentication.');
    }
    if (entry.identity !== undefined) {
      if (
        !isRecord(entry.identity) ||
        !nonempty(entry.identity.realm) ||
        (entry.identity.issuer !== undefined && !nonempty(entry.identity.issuer)) ||
        (entry.identity.email !== undefined && !nonempty(entry.identity.email)) ||
        (entry.identity.username !== undefined && !nonempty(entry.identity.username)) ||
        (entry.identity.clientId !== undefined && !nonempty(entry.identity.clientId))
      ) {
        throw new Error('Invalid Scout organization identity.');
      }
    }
    ids.add(entry.id);
  }
  if (raw.defaultProfileId !== undefined && (!isUuid(raw.defaultProfileId) || !ids.has(raw.defaultProfileId))) {
    throw new Error('The default Scout connection no longer exists. Open /scout to select one.');
  }
  return raw as ProfileRegistry;
};

export const createProfileStore = (globalDir: string, mcpFile: string) => {
  const path = join(globalDir, mcpFile);
  const read = async (): Promise<ProfileRegistry> => {
    const raw = await readPrivateJson(path);
    if (raw === undefined) return { version: 1, profiles: [] };
    return parseRegistry(raw);
  };
  const update = async (change: (registry: ProfileRegistry) => void | Promise<void>): Promise<ProfileRegistry> =>
    withStoreLock(path, async () => {
      const registry = await read();
      await change(registry);
      parseRegistry(registry);
      await writePrivateJson(path, registry);
      return registry;
    });
  return { read, update };
};

export type ProfileStore = ReturnType<typeof createProfileStore>;

// Project config selects a local saved profile; it is never a credential or URL
// source. Never silently ignore a malformed selection and fall back to another org.
export const readProjectSelection = async (cwd: string, mcpFile: string): Promise<ProjectSelection | undefined> => {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(cwd, '.pi', mcpFile), 'utf8')) as unknown;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new Error('Invalid .pi/scout.json; refusing to fall back to another organization.', { cause: error });
  }
  if (
    !isRecord(raw) ||
    !isUuid(raw.profileId) ||
    (raw.defaultTier !== undefined && !isScoutTier(raw.defaultTier)) ||
    Object.keys(raw).some((key) => !['profileId', 'defaultTier'].includes(key))
  ) {
    throw new Error('Project Scout config must select a saved profile, not define a connection.');
  }
  return raw as ProjectSelection;
};

export const resolveProfile = (registry: ProfileRegistry, id?: string): Profile | undefined => {
  const selected = id ?? registry.defaultProfileId;
  if (!selected) return undefined;
  const profile = registry.profiles.find((entry) => entry.id === selected);
  if (!profile) throw new Error('The selected Scout connection no longer exists. Open /scout to select one.');
  return profile;
};
