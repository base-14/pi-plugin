import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { profileLabel } from './config.js';
import { errorMessage } from './connection-errors.js';
import { endpointHost } from './site.js';
import { manageConnections } from './tools/connections.js';
import type { ToolDeps } from './tools/types.js';

export const registerScoutCommands = (
  pi: ExtensionAPI,
  deps: ToolDeps,
  onConnectionChanged?: () => void,
): void => {
  const completions = [
    { value: 'status', label: 'status', description: 'Show the active Scout organization and saved connections' },
    { value: 'check', label: 'check', description: 'Test connectivity and verify the active Scout connection' },
  ];

  pi.registerCommand('scout', {
    description: 'Manage base14 Scout connections or check connectivity',
    getArgumentCompletions: (prefix) => {
      const input = prefix.trimStart();
      const matches = completions.filter((item) => item.value.startsWith(input));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const command = args.trim().replace(/\s+/g, ' ');
      if (command === 'status') {
        try {
          const selected = await deps.connections.current();
          const { profiles } = await deps.connections.store.read();
          if (!selected) {
            ctx.ui.notify(
              profiles.length === 0
                ? 'No Scout connection configured. Run /scout to connect.'
                : `No Scout organization selected (${String(profiles.length)} saved). Run /scout to select one.`,
              'info',
            );
            return;
          }
          const { profile, defaultTier } = selected;
          const details = [
            `Scout: ${profileLabel(profile)} (${endpointHost(profile.endpoint)})`,
            `Realm: ${profile.identity?.realm ?? profile.org ?? '(not verified)'}`,
            `Status: ${deps.connections.isVerified ? 'Verified in this session' : 'Saved; not checked in this session'}`,
            `Auth: ${profile.auth.kind === 'oauth' ? 'OAuth' : 'Environment credentials'}`,
            ...(defaultTier ? [`Default tier: ${defaultTier}`] : []),
          ].join('\n');
          ctx.ui.notify(details, 'info');
        } catch (error) {
          ctx.ui.notify(errorMessage(error), 'error');
        }
        return;
      }

      if (command === 'check') {
        try {
          const { profile, identity, toolCount } = await deps.connections.check(AbortSignal.timeout(15_000));
          const who = identity.email ?? identity.username ?? identity.clientId ?? identity.realm;
          ctx.ui.notify(
            `Connected to ${profileLabel(profile)} (${who}) · ${endpointHost(profile.endpoint)} · ${String(toolCount)} tools available`,
            'info',
          );
        } catch (error) {
          ctx.ui.notify(errorMessage(error), 'error');
        }
        return;
      }

      if (ctx.mode !== 'tui') {
        ctx.ui.notify(
          'Use Pi TUI mode to sign in. Headless runs use saved connections or SCOUT_CLIENT_ID / SCOUT_CLIENT_SECRET from the environment.',
          'error',
        );
        return;
      }

      await ctx.waitForIdle();
      try {
        if (['', 'setup', 'configure', 'config'].includes(command)) {
          await manageConnections(deps.connections, ctx);
          onConnectionChanged?.();
        } else {
          ctx.ui.notify('Use /scout to manage connections, /scout status, or /scout check.', 'info');
        }
      } catch (error) {
        ctx.ui.notify(errorMessage(error), 'error');
      }
    },
  });
};
