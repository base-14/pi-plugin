import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthTokensSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { isRecord, isUuid } from './config.js';
import { isMissing, privateDirectory, readPrivateJson, withStoreLock, writePrivateJson } from './private-store.js';
import { endpointStorageKey, isValidEndpoint } from './site.js';

export type Credentials = {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
};

export type CredentialStore = {
  read(): Promise<Credentials>;
  write(credentials: Credentials): Promise<void>;
  clear(): Promise<void>;
  lock<T>(run: () => Promise<T>): Promise<T>;
};

export const createCredentialStore = (baseDir: string, endpoint: string, id: string): CredentialStore => {
  if (!isValidEndpoint(endpoint) || !isUuid(id)) {
    throw new Error('Invalid OAuth storage identity.');
  }
  const hostKey = endpointStorageKey(endpoint);
  const root = join(baseDir, 'scout-oauth');
  const profiles = join(root, 'profiles');
  const profileDir = join(profiles, id);
  const dir = join(profileDir, hostKey);
  const path = join(dir, 'credentials.json');

  const prepare = async () => {
    await privateDirectory(root);
    await privateDirectory(profiles);
    await privateDirectory(profileDir);
    await privateDirectory(dir);
  };

  const read = async (): Promise<Credentials> => {
    try {
      for (const directory of [root, profiles, profileDir, dir]) {
        const stat = await lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw new Error('Unsafe OAuth credential directory.');
        }
      }
    } catch (error) {
      if (isMissing(error)) return {};
      throw error;
    }

    const raw = await readPrivateJson(path);
    if (raw === undefined) return {};
    if (!isRecord(raw)) throw new Error('Invalid OAuth credentials.');
    const client = raw.client;
    const tokens = raw.tokens;
    return {
      ...(client === undefined
        ? {}
        : {
            client: (isRecord(client) && 'redirect_uris' in client
              ? OAuthClientInformationFullSchema
              : OAuthClientInformationSchema
            ).parse(client),
          }),
      ...(tokens === undefined ? {} : { tokens: OAuthTokensSchema.parse(tokens) }),
    };
  };

  return {
    read,
    async write(value) {
      await prepare();
      await writePrivateJson(path, value);
    },
    async clear() {
      await prepare();
      await writePrivateJson(path, {});
    },
    async lock(run) {
      await prepare();
      return withStoreLock(path, run);
    },
  };
};
