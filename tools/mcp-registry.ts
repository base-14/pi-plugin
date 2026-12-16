import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolAnnotations,
  ToolCallEvent,
  ToolCallEventResult,
  ToolDefinition,
  ToolNamespace,
  ToolRenderers,
} from '@earendil-works/pi-coding-agent';
import { Box, Container, Text } from '@earendil-works/pi-tui';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { TSchema } from 'typebox';
import { isRecord, profileLabel, type Profile } from '../config.js';
import { errorMessage } from '../connection-errors.js';
import { endpointHost } from '../site.js';
import {
  formatOrganizationBanner,
  type ProxyDetails,
  type ProxyToolDefinition,
  type TargetOrganization,
  type ToolDeps,
} from './types.js';

export const MCP_SERVER_NAME = 'scout';
export const MCP_NAMESPACE = 'mcp__scout';
export const CODEMODE_TOOL_NAME = 'codemode';
export const TOOL_SEARCH_TOOL_NAME = 'tool_search';
export const SCOUT_MCP_SECTION = 'scout_mcp';

const MAX_TOOL_NAME_LENGTH = 64;
const MAX_NAMESPACE_DESCRIPTION_CHARS = 250;
const DEFAULT_BACKGROUND_SYNC_TIMEOUT_MS = 5_000;
const PENDING_NAMESPACE_SYNC_TIMEOUT_MS = 60_000;
const ANNOTATION_HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const CONTENT_BLOCK_SCHEMA = {
  title: 'McpContent',
  type: 'object',
  properties: {
    type: { enum: ['text', 'image', 'audio', 'resource_link', 'resource'] },
    text: { type: 'string' },
    data: { type: 'string' },
    mimeType: { type: 'string' },
  },
  required: ['type'],
  additionalProperties: true,
} as const;

const ORGANIZATION_SCHEMA = {
  type: 'object',
  properties: {
    label: { type: 'string' },
    host: { type: 'string' },
    realm: { type: 'string' },
    region: { type: 'string' },
  },
  required: ['label', 'host', 'realm'],
  additionalProperties: false,
} as const;

const SCHEMA_DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions',
]);

/** Rewrites local JSON pointer refs (`#`, `#/$defs/...`) when embedding an outputSchema under `structuredContent`. */
export const relocateSchema = (schema: unknown, pointer: string): unknown => {
  if (Array.isArray(schema)) return schema.map((item) => relocateSchema(item, pointer));
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$ref' && typeof value === 'string' && (value === '#' || value.startsWith('#/'))) {
      out[key] = `${pointer}${value.slice(1)}`;
    } else if (SCHEMA_DATA_KEYWORDS.has(key)) {
      out[key] = value;
    } else if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, subschema]) => [name, relocateSchema(subschema, pointer)]),
      );
    } else {
      out[key] = relocateSchema(value, pointer);
    }
  }
  return out;
};

/** Pi-compatible `mcp__scout__<tool>` naming with deterministic 64-char hash truncation on overflow or collision. */
export const createScoutToolName = (
  toolName: string,
  isTaken: (candidate: string) => boolean = () => false,
): string => {
  const plain = `${MCP_NAMESPACE}__${toolName}`.replace(/[^A-Za-z0-9_]/g, '_');
  if (plain.length <= MAX_TOOL_NAME_LENGTH && !isTaken(plain)) return plain;
  const hash = createHash('sha256').update(`${MCP_SERVER_NAME}\0${toolName}`).digest('hex').slice(0, 8);
  return `${plain.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`;
};

export const normalizeInputSchema = (schema: unknown): TSchema => {
  if (!isRecord(schema) || schema.type !== 'object') {
    return { type: 'object', properties: {} } as unknown as TSchema;
  }
  return { ...schema, properties: isRecord(schema.properties) ? schema.properties : {} } as unknown as TSchema;
};

export const createMcpResultOutputSchema = (structuredContentSchema?: Record<string, unknown>): TSchema =>
  ({
    type: 'object',
    properties: {
      content: { type: 'array', items: CONTENT_BLOCK_SCHEMA },
      structuredContent: structuredContentSchema
        ? relocateSchema(structuredContentSchema, '#/properties/structuredContent')
        : {},
      isError: { type: 'boolean' },
      organization: ORGANIZATION_SCHEMA,
    },
    required: ['content'],
    additionalProperties: true,
  }) as unknown as TSchema;

export const toToolAnnotations = (tool: Tool): ToolAnnotations | undefined => {
  const annotations: ToolAnnotations = {};
  for (const hint of ANNOTATION_HINTS) {
    const value = tool.annotations?.[hint];
    if (typeof value === 'boolean') annotations[hint] = value;
  }
  return Object.keys(annotations).length > 0 ? annotations : undefined;
};

const schemaSupportsTier = (schema: unknown): boolean =>
  isRecord(schema) && isRecord(schema.properties) && 'tier' in schema.properties;

const comparable = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

export const reachesScout = (reach: 'all' | readonly string[]): boolean => {
  if (reach === 'all') return true;
  return reach.some((word) => comparable(word).includes(MCP_SERVER_NAME));
};

const EXPLICIT_CODEMODE_CALL_RE =
  /\btools\s*(?:\.\s*(?:(?:mcp\s*\.\s*)?scout(?:__|(?=\s*[.(]))|mcp__scout__)|\[\s*['"`](?:mcp__)?scout(?:__|['"`]))/i;
const EXPLICIT_DISCOVERY_NAMESPACE_ARG_RE =
  /\b(?:api|describeNamespace|describeTool)\s*\((?:[^)]*[,\[])?\s*['"`](?:mcp__)?scout(?:__[\w-]+|\.[\w-]+)?['"`]/i;
const EXPLICIT_DISCOVERY_NAMESPACE_OPT_RE =
  /\b(?:api|searchTools)\s*\([^)]*namespace\s*:\s*['"`](?:mcp__)?scout['"`]/i;
const EXPLICIT_QUERY_RE = /\bscout\b|mcp__scout/i;

const isExplicitScoutDiscovery = (toolName: string, input: Record<string, unknown>): boolean => {
  if (toolName === CODEMODE_TOOL_NAME && typeof input.code === 'string') {
    return EXPLICIT_DISCOVERY_NAMESPACE_ARG_RE.test(input.code) || EXPLICIT_DISCOVERY_NAMESPACE_OPT_RE.test(input.code);
  }
  if (toolName === TOOL_SEARCH_TOOL_NAME) {
    const ns = typeof input.namespace === 'string' ? input.namespace.trim() : '';
    if (ns) return comparable(ns) === MCP_SERVER_NAME || comparable(ns) === comparable(MCP_NAMESPACE);
    const query = typeof input.query === 'string' ? input.query : '';
    return EXPLICIT_QUERY_RE.test(query);
  }
  return false;
};

export const explicitlyTargetsScout = (toolName: string, input: Record<string, unknown>): boolean => {
  if (isExplicitScoutDiscovery(toolName, input)) return true;
  return toolName === CODEMODE_TOOL_NAME && typeof input.code === 'string' && EXPLICIT_CODEMODE_CALL_RE.test(input.code);
};

const firstSummaryLine = (text: string | undefined): string => {
  const split = (text?.trim() ?? '').split('\n').map((line) => line.trim());
  return split.find((line) => line !== '' && !line.endsWith(':')) ?? split[0] ?? '';
};

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const namespaceDescription = (profile: Profile, instructions: string | undefined): string => {
  const base = `base14 Scout observability MCP server for ${profileLabel(profile)} (${endpointHost(profile.endpoint)})`;
  const summary = firstSummaryLine(instructions);
  return truncate(
    summary ? `${base} — ${summary}` : `${base}: logs, traces, metrics, topology, alerts, APM, and RUM.`,
    MAX_NAMESPACE_DESCRIPTION_CHARS,
  );
};

interface ParsedMcpJson {
  autoEnableCodemode?: boolean;
  servers: Record<string, Record<string, unknown>>;
}

const readMcpJsonFile = async (path: string): Promise<ParsedMcpJson | undefined> => {
  try {
    const parsed = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
    if (!isRecord(parsed)) return undefined;
    const servers: Record<string, Record<string, unknown>> = {};
    if (isRecord(parsed.mcpServers)) {
      for (const [name, entry] of Object.entries(parsed.mcpServers)) {
        if (isRecord(entry)) servers[name] = entry;
      }
    }
    return {
      ...(typeof parsed.autoEnableCodemode === 'boolean' ? { autoEnableCodemode: parsed.autoEnableCodemode } : {}),
      servers,
    };
  } catch {
    return undefined;
  }
};

const isServerOverride = (entry: Record<string, unknown>): boolean =>
  entry.command === undefined && entry.url === undefined && entry.type === undefined;

export interface McpJsonSettings {
  autoEnableCodemode: boolean;
  hasConfiguredScoutServer: boolean;
}

export const readMcpJsonSettings = async (
  agentDir: string,
  cwd: string,
  projectTrusted: boolean,
): Promise<McpJsonSettings> => {
  const globalCfg = await readMcpJsonFile(join(agentDir, 'mcp.json'));
  const projectCfg = projectTrusted ? await readMcpJsonFile(join(cwd, '.pi', 'mcp.json')) : undefined;

  const effective = new Map<string, boolean>();
  for (const [name, entry] of Object.entries(globalCfg?.servers ?? {})) {
    if (!isServerOverride(entry)) effective.set(name, entry.enabled !== false);
  }
  for (const [name, entry] of Object.entries(projectCfg?.servers ?? {})) {
    if (isServerOverride(entry)) {
      if (effective.has(name) && typeof entry.enabled === 'boolean') effective.set(name, entry.enabled);
    } else {
      effective.set(name, entry.enabled !== false);
    }
  }

  let hasConfiguredScoutServer = false;
  for (const [name, enabled] of effective) {
    if (enabled && `mcp__${name.replace(/-/g, '_')}` === MCP_NAMESPACE) {
      hasConfiguredScoutServer = true;
      break;
    }
  }

  return {
    autoEnableCodemode: projectCfg?.autoEnableCodemode ?? globalCfg?.autoEnableCodemode ?? true,
    hasConfiguredScoutServer,
  };
};

const toModelContent = (
  target: TargetOrganization,
  result: CallToolResult,
): AgentToolResult<ProxyDetails>['content'] => {
  const blocks: AgentToolResult<ProxyDetails>['content'] = [{ type: 'text', text: formatOrganizationBanner(target) }];
  for (const item of result.content) {
    if (item.type === 'text') blocks.push({ type: 'text', text: item.text });
    else if (item.type === 'image') blocks.push({ type: 'image', data: item.data, mimeType: item.mimeType });
    else blocks.push({ type: 'text', text: JSON.stringify(item) });
  }
  return blocks;
};

const toScriptResult = (result: CallToolResult, target: TargetOrganization): JsonValue => {
  const { _meta: _ignored, ...clean } = result;
  return {
    ...clean,
    organization: {
      label: target.label,
      host: target.host,
      realm: target.realm,
      ...(target.region ? { region: target.region } : {}),
    },
  } as unknown as JsonValue;
};

const renderDefaultMcpResult: NonNullable<ToolRenderers['renderResult']> = (result, _options, theme, context) => {
  const details = isRecord(result.details) ? result.details : undefined;
  const profile = isRecord(details?.profile) ? details.profile : undefined;
  const bgKey = (() => {
    if (context.isPartial) return 'toolPendingBg';
    if (
      context.isError ||
      details?.state === 'error' ||
      details?.state === 'bad-input' ||
      details?.state === 'not-setup' ||
      (details?.state === 'called' && details.isError === true)
    ) {
      return 'toolErrorBg';
    }
    return 'toolSuccessBg';
  })();
  const box = new Box(1, 1, (s) => theme.bg(bgKey, s));
  if (typeof profile?.label === 'string' && typeof profile.host === 'string') {
    box.addChild(new Text(theme.fg('muted', `${profile.label} · ${profile.host}`), 0, 0));
  }
  const output = result.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text.replace(/\r/g, ''))
    .join('\n');
  if (output) box.addChild(new Text(theme.fg('toolOutput', output), 0, 0));
  return box;
};

/** Fallback renderer for resumed sessions containing `mcp__scout__*` calls before tools connect. */
export const createScoutToolRenderer =
  (): ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) => (toolName, next) => {
    const existing = next();
    if (existing) return existing;
    if (!toolName.startsWith(`${MCP_NAMESPACE}__`)) return undefined;
    return { renderShell: 'self', renderCall: () => new Container(), renderResult: renderDefaultMcpResult };
  };

export interface ScoutToolRegistryOptions {
  agentDir: string;
  proxyTool: ProxyToolDefinition;
  backgroundSyncTimeoutMs?: number;
}

export interface ScoutToolRegistry {
  readonly instructions: string | undefined;
  resetSessionDefaults(): void;
  ensureDiscoveryActive(ctx?: ExtensionContext): Promise<void>;
  sync(signal?: AbortSignal, options?: { force?: boolean }): Promise<void>;
  startBackgroundSync(): void;
  hideAll(): void;
  beforeAgentStart(sections: Record<string, string>, ctx: ExtensionContext, signal?: AbortSignal): Promise<void>;
  beforeToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined>;
}

const waitForPromise = async (promise: Promise<void>, signal?: AbortSignal): Promise<void> => {
  if (!signal) return promise;
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        onAbort = () => {
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
};

type DiscoveryHost = Pick<ExtensionAPI, 'registerTool'> &
  Partial<
    Pick<
      ExtensionAPI,
      | 'getAllTools'
      | 'getActiveTools'
      | 'setActiveTools'
      | 'getMcpServers'
      | 'registerPendingNamespace'
      | 'getPendingNamespaces'
    >
  >;

const isReachingTool = (host: DiscoveryHost, name: string): boolean =>
  host.getAllTools?.().some((tool) => tool.name === name && typeof tool.reachesTools === 'function') ?? false;

export const createScoutToolRegistry = (
  pi: ExtensionAPI,
  { connections }: ToolDeps,
  options: ScoutToolRegistryOptions,
): ScoutToolRegistry => {
  const host: DiscoveryHost = pi;
  const backgroundTimeoutMs = options.backgroundSyncTimeoutMs ?? DEFAULT_BACKGROUND_SYNC_TIMEOUT_MS;
  const registered = new Map<string, ToolDefinition>();
  const owners = new Map<string, string>();
  let currentNames = new Set<string>();
  let syncedKey: string | undefined;
  let cachedInstructions: string | undefined;
  let syncEpoch = 0;
  let inFlight:
    | { epoch: number; promise: Promise<void>; force: boolean; signal?: AbortSignal; backgroundSignal?: AbortSignal }
    | undefined;
  let backgroundAbort: AbortController | undefined;
  const pendingSyncAborts = new Set<AbortController>();
  const pendingRejecters = new Set<(reason: string) => void>();
  const ownPendingNamespaces = new WeakSet<ToolNamespace>();
  let lastProfile: Profile | undefined;
  let proxyHidden = false;
  let collisionNotified = false;
  let autoEnableApplied = false;
  let configuredScoutServer = false;
  let lastCwd = process.cwd();
  let lastTrusted = false;

  const hasExternalScoutServer = (): boolean => {
    if (configuredScoutServer) return true;
    const mcpServers = host.getMcpServers?.() ?? [];
    if (mcpServers.some((server) => `mcp__${server.name.replace(/-/g, '_')}` === MCP_NAMESPACE)) return true;
    const pending = host.getPendingNamespaces?.() ?? [];
    if (pending.some((entry) => entry.namespace.name === MCP_NAMESPACE && !ownPendingNamespaces.has(entry.namespace))) {
      return true;
    }
    const allTools = host.getAllTools?.() ?? [];
    return allTools.some((tool) => tool.name.startsWith(`${MCP_NAMESPACE}__`) && !registered.has(tool.name));
  };

  const refreshMcpJsonSettings = async (): Promise<McpJsonSettings> => {
    const settings = await readMcpJsonSettings(options.agentDir, lastCwd, lastTrusted);
    configuredScoutServer = settings.hasConfiguredScoutServer;
    return settings;
  };

  const hasDiscoveryHost = (): boolean =>
    isReachingTool(host, CODEMODE_TOOL_NAME) || isReachingTool(host, TOOL_SEARCH_TOOL_NAME);

  const isDiscoveryActive = (): boolean => {
    const active = host.getActiveTools?.() ?? [];
    return (
      (active.includes(CODEMODE_TOOL_NAME) && isReachingTool(host, CODEMODE_TOOL_NAME)) ||
      (active.includes(TOOL_SEARCH_TOOL_NAME) && isReachingTool(host, TOOL_SEARCH_TOOL_NAME))
    );
  };

  const syncProxyVisibility = (): void => {
    const shouldHide = isDiscoveryActive() && !hasExternalScoutServer();
    if (shouldHide === proxyHidden) return;
    proxyHidden = shouldHide;
    if (shouldHide) {
      host.registerTool({ ...options.proxyTool, exposure: 'hidden' });
      const active = host.getActiveTools?.();
      if (active?.includes(options.proxyTool.name)) {
        host.setActiveTools?.(active.filter((name) => name !== options.proxyTool.name));
      }
    } else {
      host.registerTool({ ...options.proxyTool, exposure: 'direct' });
    }
  };

  const hideTools = (names: Iterable<string>): void => {
    const hidden = new Set<string>();
    for (const name of names) {
      const def = registered.get(name);
      if (def) {
        host.registerTool({ ...def, exposure: 'hidden' });
        hidden.add(name);
      }
    }
    if (hidden.size > 0) {
      const active = host.getActiveTools?.();
      if (active?.some((name) => hidden.has(name))) {
        host.setActiveTools?.(active.filter((name) => !hidden.has(name)));
      }
    }
  };

  const abortBackgroundSync = (): void => {
    backgroundAbort?.abort();
    backgroundAbort = undefined;
    for (const controller of pendingSyncAborts) controller.abort();
    pendingSyncAborts.clear();
  };

  const rejectAllPending = (reason: string): void => {
    for (const rejectPending of pendingRejecters) rejectPending(reason);
    pendingRejecters.clear();
  };

  const declarePending = (promise: Promise<void>): void => {
    if (!host.registerPendingNamespace || currentNames.size > 0 || !lastProfile) return;
    if (!hasDiscoveryHost() || hasExternalScoutServer()) return;
    let rejectPending!: (reason: string) => void;
    const cancelled = new Promise<void>((_resolve, reject) => {
      rejectPending = (reason) => {
        reject(new Error(reason));
      };
    });
    const namespace: ToolNamespace = {
      name: MCP_NAMESPACE,
      aliases: [MCP_SERVER_NAME],
      description: namespaceDescription(lastProfile, undefined),
    };
    pendingRejecters.add(rejectPending);
    ownPendingNamespaces.add(namespace);
    const ready = Promise.race([
      promise.catch((error: unknown) => {
        throw new Error(errorMessage(error), { cause: error });
      }),
      cancelled,
    ]).finally(() => {
      pendingRejecters.delete(rejectPending);
    });
    ready.catch(() => undefined);
    host.registerPendingNamespace(namespace, ready);
  };

  const hideAll = (): void => {
    syncEpoch++;
    abortBackgroundSync();
    rejectAllPending('The Scout organization changed. Retry the Scout lookup.');
    syncedKey = undefined;
    cachedInstructions = undefined;
    inFlight = undefined;
    hideTools(currentNames);
    currentNames = new Set();
  };

  const resetSessionDefaults = (): void => {
    autoEnableApplied = false;
    collisionNotified = false;
  };

  const ensureDiscoveryActive = async (ctx?: ExtensionContext): Promise<void> => {
    if (ctx) {
      lastCwd = ctx.cwd;
      lastTrusted = ctx.isProjectTrusted();
    }
    if (!hasDiscoveryHost()) return;
    const mcpJson = await refreshMcpJsonSettings();
    if (hasExternalScoutServer()) {
      if (!collisionNotified) {
        collisionNotified = true;
        ctx?.ui.notify(
          'An external "scout" MCP server is configured in mcp.json; keeping the scout proxy tool to avoid colliding with mcp__scout__*.',
          'warning',
        );
      }
      if (currentNames.size > 0) hideAll();
      syncProxyVisibility();
      return;
    }

    let hasProfile = false;
    try {
      const selected = await connections.current();
      lastProfile = selected?.profile;
      hasProfile = selected !== undefined;
    } catch {
      lastProfile = undefined;
      hasProfile = false;
    }
    if (!autoEnableApplied && hasProfile) {
      autoEnableApplied = true;
      if (!isDiscoveryActive() && isReachingTool(host, CODEMODE_TOOL_NAME) && mcpJson.autoEnableCodemode) {
        const active = host.getActiveTools?.() ?? [];
        if (!active.includes(CODEMODE_TOOL_NAME)) {
          host.setActiveTools?.([...active, CODEMODE_TOOL_NAME]);
        }
      }
    }

    syncProxyVisibility();
  };

  const buildToolDefinition = (tool: Tool, piName: string, namespace: ToolNamespace): ToolDefinition => {
    const annotations = toToolAnnotations(tool);
    const title = tool.annotations?.title;
    const description = tool.description?.trim() || title || `base14 Scout MCP tool ${tool.name}`;
    const supportsTier = schemaSupportsTier(tool.inputSchema);

    return {
      name: piName,
      label: `${MCP_SERVER_NAME}/${tool.name}`,
      description,
      parameters: normalizeInputSchema(tool.inputSchema),
      outputSchema: createMcpResultOutputSchema(isRecord(tool.outputSchema) ? tool.outputSchema : undefined),
      exposure: 'deferred',
      namespace,
      ...(annotations ? { annotations } : {}),
      renderShell: 'self',
      renderCall: () => new Container(),
      renderResult: renderDefaultMcpResult,
      async execute(_toolCallId, params, signal): Promise<AgentToolResult<ProxyDetails>> {
        if (syncedKey === undefined) await sync(signal);
        const epoch = syncEpoch;
        if (!currentNames.has(piName)) {
          throw new Error(`Scout tool "${tool.name}" is not available for the current organization.`);
        }
        const { client: mcp, profile, identity, defaultTier } = await connections.connection(signal);
        if (epoch !== syncEpoch) {
          throw new Error('The Scout organization changed. Retry the Scout tool call.');
        }
        const target: TargetOrganization = {
          id: profile.id,
          label: profileLabel(profile),
          endpoint: profile.endpoint,
          host: endpointHost(profile.endpoint),
          realm: identity.realm,
          ...(profile.region ? { region: profile.region } : {}),
        };
        let toolArgs = isRecord(params) ? { ...params } : undefined;
        if (supportsTier && defaultTier && toolArgs?.tier === undefined) {
          toolArgs = { ...(toolArgs ?? {}), tier: defaultTier };
        }

        const result = await mcp.callTool(tool.name, toolArgs, signal);
        return {
          content: toModelContent(target, result),
          structuredContent: toScriptResult(result, target),
          ...(result.isError ? { isError: true } : {}),
          details: {
            state: 'called',
            tool: tool.name,
            isError: result.isError ?? false,
            structuredContent: result.structuredContent,
            profile: target,
          },
        };
      },
    };
  };

  const performSync = async (epoch: number, signal: AbortSignal | undefined, force: boolean): Promise<void> => {
    if (!hasDiscoveryHost()) return;
    await refreshMcpJsonSettings();
    if (epoch !== syncEpoch || hasExternalScoutServer()) return;
    const selected = await connections.current();
    if (epoch !== syncEpoch) return;
    lastProfile = selected?.profile;
    if (!selected) {
      hideAll();
      return;
    }
    const key = JSON.stringify([selected.profile.id, selected.profile.endpoint, selected.profile.auth]);
    if (!force && syncedKey === key && currentNames.size > 0) return;

    const { client, profile } = await connections.connection(signal);
    if (epoch !== syncEpoch) return;
    const [tools, instructions] = await Promise.all([client.listTools(signal), client.instructions(signal)]);
    if (epoch !== syncEpoch) return;

    const namespace: ToolNamespace = {
      name: MCP_NAMESPACE,
      aliases: [MCP_SERVER_NAME],
      description: namespaceDescription(profile, instructions),
      ...(instructions ? { instructions } : {}),
    };

    const previous = currentNames;
    const next = new Set<string>();
    const plain = [...new Set(tools.map((tool) => tool.name))].map((name) => createScoutToolName(name));
    const assignName = (upstream: string): string => {
      const assigned = createScoutToolName(upstream, (candidate) => {
        const existingOwner = owners.get(candidate);
        return (
          (existingOwner !== undefined && existingOwner !== upstream) ||
          next.has(candidate) ||
          plain.indexOf(candidate) !== plain.lastIndexOf(candidate)
        );
      });
      owners.set(assigned, upstream);
      next.add(assigned);
      return assigned;
    };

    const nextDefs: ToolDefinition[] = tools.map((tool) => buildToolDefinition(tool, assignName(tool.name), namespace));

    currentNames = next;
    syncedKey = key;
    cachedInstructions = instructions;

    for (const def of nextDefs) {
      registered.set(def.name, def);
      pi.registerTool(def);
    }

    const removed = [...previous].filter((name) => !next.has(name));
    if (removed.length > 0) hideTools(removed);
  };

  const sync = async (
    signal?: AbortSignal,
    syncOptions?: { force?: boolean; backgroundSignal?: AbortSignal },
  ): Promise<void> => {
    if (!hasDiscoveryHost() || hasExternalScoutServer()) return;
    const force = syncOptions?.force ?? false;
    const epoch = syncEpoch;
    const previous = inFlight;
    if (previous?.epoch === epoch && !previous.signal?.aborted && (!force || previous.force)) {
      return waitForPromise(previous.promise, signal);
    }
    const run = async () => {
      if (previous?.epoch === epoch) {
        await waitForPromise(previous.promise, signal).catch(() => undefined);
        if (epoch !== syncEpoch) return;
      }
      await performSync(epoch, signal, force);
    };
    const promise = run().finally(() => {
      if (inFlight?.promise === promise) inFlight = undefined;
    });
    inFlight = { epoch, promise, force, signal, backgroundSignal: syncOptions?.backgroundSignal };
    return promise;
  };

  const startBackgroundSync = (): void => {
    if (!hasDiscoveryHost() || hasExternalScoutServer()) return;
    abortBackgroundSync();
    const controller = new AbortController();
    backgroundAbort = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(backgroundTimeoutMs)]);
    const promise = sync(signal, { backgroundSignal: signal });
    declarePending(promise);
    void promise
      .catch(() => undefined)
      .finally(() => {
        if (backgroundAbort === controller) backgroundAbort = undefined;
      });
  };

  const beforeAgentStart = async (
    sections: Record<string, string>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<void> => {
    const onBudgetExpired = () => {
      abortBackgroundSync();
    };
    if (signal?.aborted) onBudgetExpired();
    else signal?.addEventListener('abort', onBudgetExpired, { once: true });
    try {
      await ensureDiscoveryActive(ctx);
      if (!isDiscoveryActive() || hasExternalScoutServer()) {
        Reflect.deleteProperty(sections, SCOUT_MCP_SECTION);
        return;
      }
      const listedInCodemode =
        Object.hasOwn(sections, CODEMODE_TOOL_NAME) && sections[CODEMODE_TOOL_NAME].includes(MCP_NAMESPACE);
      if (listedInCodemode) {
        Reflect.deleteProperty(sections, SCOUT_MCP_SECTION);
        return;
      }

      let selected;
      try {
        selected = await connections.current();
      } catch {
        selected = undefined;
      }
      const via = (host.getActiveTools?.() ?? []).includes(CODEMODE_TOOL_NAME)
        ? 'from `codemode` scripts (call `await api("scout")` to inspect available tools)'
        : 'via `tool_search` (search for `scout`)';
      sections[SCOUT_MCP_SECTION] = selected
        ? `base14 Scout MCP tools (namespace \`${MCP_NAMESPACE}\`, alias \`${MCP_SERVER_NAME}\`) for ${profileLabel(selected.profile)} (${endpointHost(selected.profile.endpoint)}) are reached ${via}.`
        : 'base14 Scout MCP is not configured yet. Ask the user to open /scout to sign in and connect an organization.';
    } finally {
      signal?.removeEventListener('abort', onBudgetExpired);
    }
  };

  const beforeToolCall = async (
    event: ToolCallEvent,
    ctx: ExtensionContext,
  ): Promise<ToolCallEventResult | undefined> => {
    if (!hasDiscoveryHost() || hasExternalScoutServer()) return undefined;
    const tool = host.getAllTools?.().find((candidate) => candidate.name === event.toolName);
    if (!tool) return undefined;
    const reach = tool.reachesTools?.(event.input);
    if (reach !== undefined) {
      const explicitDiscovery = isExplicitScoutDiscovery(event.toolName, event.input);
      const explicit = explicitDiscovery || explicitlyTargetsScout(event.toolName, event.input);
      if (!reachesScout(reach) && !explicit) return undefined;
      if (!explicit && syncedKey !== undefined && currentNames.size > 0) return undefined;
      const lookupEpoch = syncEpoch;
      const selectionChanged = {
        block: true,
        reason: 'The Scout organization changed. Retry the Scout lookup.',
      };
      const joinedBackgroundSignal = inFlight?.backgroundSignal;

      if (
        event.toolName === CODEMODE_TOOL_NAME &&
        host.registerPendingNamespace &&
        lastProfile &&
        currentNames.size === 0
      ) {
        if (explicit) {
          const runTrackedSync = async () => {
            const controller = new AbortController();
            pendingSyncAborts.add(controller);
            const trackedSignal = AbortSignal.any([
              controller.signal,
              ...(ctx.signal ? [ctx.signal] : []),
              AbortSignal.timeout(PENDING_NAMESPACE_SYNC_TIMEOUT_MS),
            ]);
            try {
              await sync(trackedSignal, { force: false });
              trackedSignal.throwIfAborted();
            } finally {
              pendingSyncAborts.delete(controller);
            }
          };
          const pendingPromise = (async () => {
            try {
              if (joinedBackgroundSignal) {
                await sync(ctx.signal, { force: false });
                ctx.signal?.throwIfAborted();
              } else {
                await runTrackedSync();
              }
            } catch (error) {
              if (lookupEpoch !== syncEpoch) throw new Error(selectionChanged.reason, { cause: error });
              if (joinedBackgroundSignal?.aborted && currentNames.size === 0 && !ctx.signal?.aborted) {
                await runTrackedSync();
                if (lookupEpoch !== syncEpoch) throw new Error(selectionChanged.reason);
                return;
              }
              throw error;
            }
            if (lookupEpoch !== syncEpoch) throw new Error(selectionChanged.reason);
          })();
          pendingPromise.catch(() => undefined);
          declarePending(pendingPromise);
        }
        return undefined;
      }

      const syncSignal = explicit
        ? ctx.signal
        : ctx.signal
          ? AbortSignal.any([ctx.signal, AbortSignal.timeout(backgroundTimeoutMs)])
          : AbortSignal.timeout(backgroundTimeoutMs);
      const forceRefresh = explicitDiscovery && currentNames.size > 0;
      try {
        await sync(syncSignal, { force: forceRefresh });
      } catch (error) {
        if (explicit && joinedBackgroundSignal?.aborted && !ctx.signal?.aborted) {
          if (lookupEpoch !== syncEpoch) return selectionChanged;
          if (currentNames.size > 0) return undefined;
          try {
            await sync(ctx.signal, { force: false });
            return lookupEpoch === syncEpoch ? undefined : selectionChanged;
          } catch (retryError) {
            return { block: true, reason: errorMessage(retryError) };
          }
        }
        if (explicit && currentNames.size === 0) {
          return lookupEpoch === syncEpoch ? { block: true, reason: errorMessage(error) } : selectionChanged;
        }
      }
      if (explicit && lookupEpoch !== syncEpoch) return selectionChanged;
      return undefined;
    }

    if (registered.has(event.toolName)) {
      try {
        await sync(ctx.signal);
      } catch (error) {
        throw new Error(`Scout tool "${event.toolName}" failed: ${errorMessage(error)}`, { cause: error });
      }
    }
    return undefined;
  };

  return {
    get instructions() {
      return cachedInstructions;
    },
    resetSessionDefaults,
    ensureDiscoveryActive,
    sync,
    startBackgroundSync,
    hideAll,
    beforeAgentStart,
    beforeToolCall,
  };
};
