import { defineTool, type AgentToolResult } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { profileLabel, type Profile } from '../config.js';
import { errorMessage, IdentityMismatch, SignInRequired } from '../connection-errors.js';
import { endpointHost } from '../site.js';
import type { ToolDeps } from './types.js';

const savedConnectionSchema = Type.Object({
  profileId: Type.String(),
  label: Type.String(),
  endpoint: Type.String(),
  host: Type.String(),
  org: Type.Optional(Type.String()),
  region: Type.Optional(Type.String()),
  realm: Type.Optional(Type.String()),
  selected: Type.Boolean(),
});

const scoutConfigOutputSchema = Type.Object({
  state: Type.String(),
  profile: Type.Optional(
    Type.Object({
      profileId: Type.String(),
      label: Type.String(),
      endpoint: Type.String(),
      host: Type.String(),
      org: Type.Optional(Type.String()),
      region: Type.Optional(Type.String()),
      realm: Type.Optional(Type.String()),
      email: Type.Optional(Type.String()),
      auth: Type.Union([Type.Literal('oauth'), Type.Literal('client_credentials')]),
      verified: Type.Boolean(),
      defaultTier: Type.Optional(Type.Union([Type.Literal('production'), Type.Literal('staging')])),
      scope: Type.Union([Type.Literal('project'), Type.Literal('profile')]),
      toolCount: Type.Optional(Type.Number()),
    }),
  ),
  savedConnections: Type.Array(savedConnectionSchema),
  error: Type.Optional(Type.String()),
});

const savedConnectionsText = (profiles: Profile[], selectedId?: string): string[] =>
  profiles.length === 0
    ? []
    : [
        'Saved connections:',
        ...profiles.map(
          (entry) =>
            `- ${profileLabel(entry)} · ${endpointHost(entry.endpoint)} · profileId ${entry.id}${entry.id === selectedId ? ' (selected)' : ''}`,
        ),
      ];

const savedConnectionsData = (profiles: Profile[], selectedId?: string) =>
  profiles.map((entry) => ({
    profileId: entry.id,
    label: profileLabel(entry),
    endpoint: entry.endpoint,
    host: endpointHost(entry.endpoint),
    ...(entry.org ? { org: entry.org } : {}),
    ...(entry.region ? { region: entry.region } : {}),
    ...(entry.identity?.realm ? { realm: entry.identity.realm } : {}),
    selected: entry.id === selectedId,
  }));

export const createScoutConfig = ({ connections }: ToolDeps, onChanged?: () => void) =>
  defineTool({
    name: 'scout_config',
    label: 'base14 Scout Connection',
    // A switch replaces the shared MCP client, so run sequentially against sibling tool calls.
    executionMode: 'sequential',
    description:
      'Show the selected base14 Scout organization and saved connections, check connectivity (action "check"), or switch this session to another saved connection (action "switch" with its profileId). Switch only when the user\'s request targets another organization. Never starts browser login; ask the user to open /scout to sign in or add an organization.',
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal('status'), Type.Literal('check'), Type.Literal('switch')])),
      profileId: Type.Optional(Type.String({ description: 'Saved connection ID to switch to (from status).' })),
    }),
    outputSchema: scoutConfigOutputSchema,
    async execute(_id, params, signal): Promise<AgentToolResult<{ state: string; profileId?: string }>> {
      const bounded = () =>
        signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
      try {
        if (params.action === 'switch') {
          if (!params.profileId) {
            const msg = 'Provide the profileId of a saved connection to switch to.';
            return {
              content: [{ type: 'text' as const, text: msg }],
              structuredContent: { state: 'bad-input', savedConnections: [], error: msg },
              details: { state: 'bad-input' },
            };
          }
          if (connections.selection !== params.profileId) {
            await connections.select(params.profileId, bounded());
            onChanged?.();
          }
        }

        let selected = await connections.current();
        if (!selected) {
          const { profiles } = await connections.store.read();
          const text = [
            'No base14 Scout organization selected.',
            ...savedConnectionsText(profiles),
            'Open /scout to connect.',
          ].join('\n');
          return {
            content: [{ type: 'text' as const, text }],
            structuredContent: { state: 'not-connected', savedConnections: savedConnectionsData(profiles) },
            details: { state: 'not-connected' },
          };
        }

        let toolCount: number | undefined;
        if (params.action === 'check') {
          const checked = await connections.check(bounded());
          selected = checked;
          toolCount = checked.toolCount;
        }

        const { profile, defaultTier, scope } = selected;
        const registry = await connections.store.read();
        const status = connections.isVerified ? 'Verified in this session' : 'Saved; not checked in this session';
        const host = endpointHost(profile.endpoint);
        const text = [
          `base14 Scout: ${profileLabel(profile)}`,
          `Endpoint: ${profile.endpoint}`,
          ...(profile.region ? [`Region: ${profile.region}`] : []),
          `Status: ${status}`,
          `Realm: ${profile.identity?.realm ?? profile.org ?? '(not verified yet)'}`,
          ...(profile.identity?.email ? [`User: ${profile.identity.email}`] : []),
          `Auth: ${profile.auth.kind === 'oauth' ? 'OAuth' : 'Client credentials / token from environment'}`,
          ...(defaultTier ? [`Default tier (${scope}): ${defaultTier}`] : []),
          ...(toolCount !== undefined ? [`Available tools: ${String(toolCount)}`] : []),
          ...savedConnectionsText(registry.profiles, profile.id),
          'Open /scout to sign in or manage connections.',
        ].join('\n');

        return {
          content: [{ type: 'text' as const, text }],
          structuredContent: {
            state: 'status',
            profile: {
              profileId: profile.id,
              label: profileLabel(profile),
              endpoint: profile.endpoint,
              host,
              ...(profile.org ? { org: profile.org } : {}),
              ...(profile.region ? { region: profile.region } : {}),
              ...(profile.identity?.realm ? { realm: profile.identity.realm } : {}),
              ...(profile.identity?.email ? { email: profile.identity.email } : {}),
              auth: profile.auth.kind,
              verified: connections.isVerified,
              ...(defaultTier ? { defaultTier } : {}),
              scope,
              ...(toolCount !== undefined ? { toolCount } : {}),
            },
            savedConnections: savedConnectionsData(registry.profiles, profile.id),
          },
          details: { state: 'status', profileId: profile.id },
        };
      } catch (error) {
        const message = errorMessage(error);
        const state =
          error instanceof SignInRequired
            ? 'sign-in-required'
            : error instanceof IdentityMismatch
              ? 'identity-mismatch'
              : 'error';
        return {
          content: [{ type: 'text' as const, text: message }],
          structuredContent: { state, savedConnections: [], error: message },
          isError: true,
          details: { state },
        };
      }
    },
  });
