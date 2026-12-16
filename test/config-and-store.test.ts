import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createProfileStore,
  parseRegistry,
  profileLabel,
  readProjectSelection,
  resolveProfile,
  type Profile,
} from '../config.js';
import { createCredentialStore } from '../oauth-store.js';
import { readPrivateJson, writePrivateJson } from '../private-store.js';

describe('private store, profile registry, and credential store', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'scout-pi-plugin-test-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes private JSON with 0600 file and 0700 dir permissions and rejects symlinks', async () => {
    const nested = join(dir, 'private', 'state.json');
    await writePrivateJson(nested, { ok: true });

    const dirStat = await stat(join(dir, 'private'));
    const fileStat = await stat(nested);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(await readPrivateJson(nested)).toEqual({ ok: true });

    const link = join(dir, 'private', 'link.json');
    await symlink(nested, link);
    await expect(readPrivateJson(link)).rejects.toThrow(/Not a regular Scout state file/i);
  });

  it('persists profiles, validates registry invariants, and resolves selections', async () => {
    const store = createProfileStore(dir, 'scout.json');
    expect(await store.read()).toEqual({ version: 1, profiles: [] });

    const profile: Profile = {
      id: randomUUID(),
      endpoint: 'https://acme.api.use1-scout.base14.io/mcp/v1',
      org: 'acme',
      region: 'use1',
      label: 'Acme\u0007 Prod',
      defaultTier: 'production',
      auth: { kind: 'oauth', store: randomUUID() },
      identity: { realm: 'acme', issuer: 'https://id.base14.io/realms/acme', email: 'dev@acme.com' },
    };

    const updated = await store.update((registry) => {
      registry.profiles.push(profile);
      registry.defaultProfileId = profile.id;
    });
    expect(updated.profiles).toHaveLength(1);
    expect(resolveProfile(updated)?.id).toBe(profile.id);
    expect(profileLabel(profile)).toBe('Acme Prod');

    expect(() =>
      parseRegistry({ version: 1, profiles: [], defaultProfileId: randomUUID() }),
    ).toThrow(/default Scout connection no longer exists/i);
  });

  it('reads valid .pi/scout.json and refuses malformed project configs without falling back', async () => {
    const id = randomUUID();
    expect(await readProjectSelection(dir, 'scout.json')).toBeUndefined();

    await mkdir(join(dir, '.pi'), { recursive: true });
    await writeFile(join(dir, '.pi', 'scout.json'), JSON.stringify({ profileId: id, defaultTier: 'staging' }));
    expect(await readProjectSelection(dir, 'scout.json')).toEqual({ profileId: id, defaultTier: 'staging' });

    await writeFile(
      join(dir, '.pi', 'scout.json'),
      JSON.stringify({ profileId: id, endpoint: 'https://evil.example.com/mcp/v1' }),
    );
    await expect(readProjectSelection(dir, 'scout.json')).rejects.toThrow(/must select a saved profile/i);

    await writeFile(join(dir, '.pi', 'scout.json'), '{not-json');
    await expect(readProjectSelection(dir, 'scout.json')).rejects.toThrow(/Invalid \.pi\/scout\.json/i);
  });

  it('stores, locks, and clears OAuth credentials per profile', async () => {
    const endpoint = 'https://acme.api.use1-scout.base14.io/mcp/v1';
    const storeId = randomUUID();
    const creds = createCredentialStore(dir, endpoint, storeId);

    expect(await creds.read()).toEqual({});
    await creds.lock(async () => {
      await creds.write({
        client: { client_id: 'dyn-client-1' },
        tokens: { access_token: 'tok-1', token_type: 'Bearer', refresh_token: 'ref-1' },
      });
    });

    const loaded = await creds.read();
    expect(loaded.client?.client_id).toBe('dyn-client-1');
    expect(loaded.tokens?.access_token).toBe('tok-1');

    await creds.clear();
    expect(await creds.read()).toEqual({});
  });
});
