import { BorderedLoader, DynamicBorder, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { Container, Input, Key, matchesKey, SelectList, Text, truncateToWidth } from '@earendil-works/pi-tui';
import type { SelectItem } from '@earendil-works/pi-tui';
import { profileLabel, profileSubtitle, type Profile, type ScoutTier } from '../config.js';
import { errorMessage, SignInRequired } from '../connection-errors.js';
import type { Connections } from '../connections.js';
import { endpointHost } from '../site.js';
import { fuzzyFilterByText } from '../text.js';
import { pickScoutEndpoint } from './tui.js';

export const withConnectionProgress = async <T>(
  ctx: ExtensionCommandContext,
  message: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> => {
  const result = await ctx.ui.custom<{ ok: true; value: T } | { ok: false; error?: unknown }>(
    (tui, theme, _keys, done) => {
      const loader = new BorderedLoader(tui, theme, message);
      const disposal = new AbortController();
      const signal = AbortSignal.any([loader.signal, disposal.signal]);
      const dispose = loader.dispose.bind(loader);
      loader.dispose = () => {
        disposal.abort();
        dispose();
      };
      loader.onAbort = () => {
        /* loader.signal is aborted; operation owns cleanup */
      };
      void operation(signal).then(
        (value) => {
          done({ ok: true, value });
        },
        (error: unknown) => {
          done({ ok: false, error: signal.aborted ? undefined : error });
        },
      );
      return loader;
    },
  );
  if (!result.ok && result.error) ctx.ui.notify(errorMessage(result.error), 'error');
  return result;
};

type Choice = { action: 'select' | 'details'; id: string } | { action: 'add' };

export const pickOrganization = async (
  ctx: ExtensionCommandContext,
  profiles: Profile[],
  selected?: string | null,
): Promise<Choice | null> =>
  ctx.ui.custom<Choice | null>((tui, theme, _keys, done) => {
    const input = new Input();
    const items: SelectItem[] = profiles.map((profile) => ({
      value: profile.id,
      label: profileLabel(profile),
      description: `${profileSubtitle(profile)}${profile.id === selected ? ' · current' : ''}`,
    }));
    items.push({
      value: 'add',
      label: 'Connect another organization…',
      description: 'Sign in without replacing your saved connections',
    });

    const buildList = (visible: SelectItem[]) => {
      const next = new SelectList(visible, 9, {
        selectedPrefix: (text) => theme.fg('accent', text),
        selectedText: (text) => theme.fg('accent', text),
        description: (text) => theme.fg('muted', text),
        scrollInfo: (text) => theme.fg('dim', text),
        noMatch: (text) => theme.fg('warning', text),
      });
      next.onSelect = (item) => {
        done(item.value === 'add' ? { action: 'add' } : { action: 'select', id: item.value });
      };
      next.onCancel = () => {
        done(null);
      };
      return next;
    };

    let list = buildList(items);
    const rows = new Container();
    rows.addChild(list);

    const body = new Container();
    body.addChild(new DynamicBorder((text: string) => theme.fg('accent', text)));
    body.addChild(new Text(theme.fg('accent', theme.bold('base14 Scout organizations')), 1, 0));
    body.addChild(new Text('Search by organization, region, or label', 1, 0));
    body.addChild(input);
    body.addChild(rows);
    body.addChild(new Text(theme.fg('dim', '↑↓ navigate · enter switch · tab details · esc close'), 1, 0));
    body.addChild(new DynamicBorder((text: string) => theme.fg('accent', text)));

    return {
      get focused() {
        return input.focused;
      },
      set focused(value: boolean) {
        input.focused = value;
      },
      render: (width: number) => body.render(width).map((line) => truncateToWidth(line, width)),
      invalidate() {
        body.invalidate();
      },
      handleInput(data: string) {
        if (matchesKey(data, Key.tab)) {
          const item = list.getSelectedItem();
          if (item && item.value !== 'add') done({ action: 'details', id: item.value });
        } else if ([Key.up, Key.down, Key.enter, Key.escape].some((key) => matchesKey(data, key))) {
          list.handleInput(data);
        } else {
          input.handleInput(data);
          list = buildList([
            ...fuzzyFilterByText(
              items.slice(0, -1),
              input.getValue(),
              (item) => `${item.label} ${item.description ?? ''}`,
            ),
            items[items.length - 1],
          ]);
          rows.clear();
          rows.addChild(list);
        }
        tui.requestRender();
      },
    };
  });

const connect = async (
  connections: Connections,
  ctx: ExtensionCommandContext,
  existing?: Profile,
): Promise<boolean> => {
  let targetEndpoint = existing?.endpoint;
  if (!targetEndpoint) {
    const picked = await pickScoutEndpoint(ctx);
    if (!picked) return false;
    if (
      !picked.isKnown &&
      !(await ctx.ui.confirm(
        'Connect to a custom MCP server?',
        `Credentials will be sent to ${picked.endpoint}. Only continue if you trust this server.`,
      ))
    ) {
      return false;
    }
    targetEndpoint = picked.endpoint;
  }

  let kind = existing?.auth.kind;
  if (!kind && connections.hasEnvironmentAuth) {
    const choice = await ctx.ui.select('Authentication method', [
      'Browser sign-in (OAuth)',
      'Use credentials from the environment',
    ]);
    if (!choice) return false;
    kind = choice === 'Browser sign-in (OAuth)' ? 'oauth' : 'client_credentials';
  }

  const authKind = kind ?? 'oauth';
  const activate = !existing || connections.selection === existing.id;
  const endpoint = targetEndpoint;
  const result = await withConnectionProgress(
    ctx,
    authKind === 'oauth' ? 'Complete Scout sign-in in your browser…' : 'Verifying Scout credentials…',
    async (signal) => {
      const profile = await connections.signIn(endpoint, authKind, existing, signal);
      if (activate) await connections.select(profile.id, signal);
      return profile;
    },
  );
  if (!result.ok) return false;
  ctx.ui.notify(
    `${activate ? 'Connected' : 'Signed in'} to ${profileLabel(result.value)} · ${endpointHost(result.value.endpoint)}`,
    'info',
  );
  return true;
};

const select = async (connections: Connections, ctx: ExtensionCommandContext, profile: Profile): Promise<void> => {
  await withConnectionProgress(ctx, `Connecting to ${profileLabel(profile)}…`, async (signal) => {
    try {
      await connections.select(profile.id, signal);
    } catch (error) {
      if (error instanceof SignInRequired) {
        throw new Error('Sign-in required. Open this connection’s details and choose “Sign in again”.');
      }
      throw error;
    }
  });
};

const checkConnection = async (connections: Connections, ctx: ExtensionCommandContext): Promise<void> => {
  const result = await withConnectionProgress(ctx, 'Checking Scout connection…', (signal) =>
    connections.check(AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
  );
  if (!result.ok) return;
  const { profile, identity, toolCount } = result.value;
  const who = identity.email ?? identity.username ?? identity.clientId ?? identity.realm;
  ctx.ui.notify(
    `Connected to ${profileLabel(profile)} (${who}) · ${endpointHost(profile.endpoint)} · ${String(toolCount)} tools available`,
    'info',
  );
};

const pickDefaultTier = async (
  ctx: ExtensionCommandContext,
  current?: ScoutTier,
): Promise<{ set: true; tier: ScoutTier | undefined } | { set: false }> => {
  const options = [
    `No default tier${current === undefined ? ' (current)' : ''}`,
    `production${current === 'production' ? ' (current)' : ''}`,
    `staging${current === 'staging' ? ' (current)' : ''}`,
  ];
  const choice = await ctx.ui.select('Default telemetry tier for queries', options);
  if (!choice) return { set: false };
  if (choice.startsWith('production')) return { set: true, tier: 'production' };
  if (choice.startsWith('staging')) return { set: true, tier: 'staging' };
  return { set: true, tier: undefined };
};

const details = async (connections: Connections, ctx: ExtensionCommandContext, profile: Profile): Promise<void> => {
  const identity = profile.identity;
  const title = [
    profileLabel(profile),
    profile.endpoint,
    identity
      ? `Realm: ${identity.realm}${identity.email ? ` · ${identity.email}` : identity.clientId ? ` · client ${identity.clientId}` : ''}`
      : 'Organization not yet verified',
    `Auth: ${profile.auth.kind === 'oauth' ? 'Browser sign-in (OAuth)' : 'Environment credentials'}`,
    ...(profile.defaultTier ? [`Default tier: ${profile.defaultTier}`] : []),
  ].join('\n');

  const choice = await ctx.ui.select(title, [
    'Use for this session',
    'Use by default for new sessions',
    'Use for this project',
    'Set default tier',
    'Rename',
    ...(profile.auth.kind === 'oauth' ? ['Sign in again', 'Sign out on this device'] : []),
    'Remove saved connection',
  ]);

  if (choice === 'Use for this session') {
    await select(connections, ctx, profile);
  } else if (choice === 'Use by default for new sessions') {
    await connections.setDefault(profile.id);
    ctx.ui.notify(`${profileLabel(profile)} is now the default Scout connection for new sessions.`, 'info');
  } else if (choice === 'Use for this project') {
    if (
      await ctx.ui.confirm(
        'Save project selection?',
        'Write this connection selection to .pi/scout.json? Existing project overrides will be updated.',
      )
    ) {
      await connections.useForProject(profile.id, profile.defaultTier);
      ctx.ui.notify(`Saved ${profileLabel(profile)} to .pi/scout.json.`, 'info');
    }
  } else if (choice === 'Set default tier') {
    const picked = await pickDefaultTier(ctx, profile.defaultTier);
    if (picked.set) {
      await connections.setDefaultTier(profile.id, picked.tier);
      ctx.ui.notify(
        picked.tier
          ? `Default tier for ${profileLabel(profile)} set to ${picked.tier}.`
          : `Cleared default tier for ${profileLabel(profile)}.`,
        'info',
      );
    }
  } else if (choice === 'Rename') {
    const label = await ctx.ui.input('Optional connection label', profile.label ?? '');
    if (label !== undefined) await connections.rename(profile.id, label);
  } else if (choice === 'Sign in again') {
    await connect(connections, ctx, profile);
  } else if (
    choice === 'Sign out on this device' &&
    (await ctx.ui.confirm(
      'Sign out?',
      `This clears ${profileLabel(profile)} credentials for every Pi session on this device. Other connections are unchanged.`,
    ))
  ) {
    await connections.signOut(profile);
    ctx.ui.notify(`Signed out of ${profileLabel(profile)}.`, 'info');
  } else if (
    choice === 'Remove saved connection' &&
    (await ctx.ui.confirm(
      'Remove connection?',
      `Remove ${profileLabel(profile)} and its locally stored credentials? Sessions or projects selecting it will need another selection.`,
    ))
  ) {
    await connections.remove(profile);
    ctx.ui.notify(`Removed ${profileLabel(profile)}.`, 'info');
  }
};

export const manageConnections = async (connections: Connections, ctx: ExtensionCommandContext): Promise<void> => {
  for (;;) {
    const registry = await connections.store.read();
    if (registry.profiles.length === 0) {
      await connect(connections, ctx);
      return;
    }
    if (registry.profiles.length > 1) {
      const choice = await pickOrganization(ctx, registry.profiles, connections.selection);
      if (!choice) return;
      if (choice.action === 'add') {
        await connect(connections, ctx);
      } else {
        const profile = registry.profiles.find((entry) => entry.id === choice.id)!;
        if (choice.action === 'select') {
          await select(connections, ctx, profile);
          return;
        }
        await details(connections, ctx, profile);
      }
      continue;
    }
    const profile = registry.profiles[0];
    const choice = await ctx.ui.select(`base14 Scout · ${profileLabel(profile)}\n${profile.endpoint}`, [
      'Check connection',
      'Connection details',
      ...(profile.auth.kind === 'oauth' ? ['Sign in again'] : []),
      'Connect another organization',
    ]);
    if (!choice) return;
    if (choice === 'Check connection') await checkConnection(connections, ctx);
    else if (choice === 'Connection details') await details(connections, ctx, profile);
    else if (choice === 'Sign in again') await connect(connections, ctx, profile);
    else if (choice === 'Connect another organization') await connect(connections, ctx);
  }
};
