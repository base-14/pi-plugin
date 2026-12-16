import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { registerScoutCommands } from './commands.js';
import { isRecord, profileLabel } from './config.js';
import { Connections } from './connections.js';
import { globalScoutDir, resolveAgentDir } from './paths.js';
import { endpointHost } from './site.js';
import { lines } from './text.js';
import { createScoutToolRegistry, createScoutToolRenderer } from './tools/mcp-registry.js';
import { createScoutProxy } from './tools/proxy.js';
import { createScoutConfig } from './tools/scout-config.js';
import { makeConnectionBuilder } from './url.js';

const PLUGIN_VERSION = '0.1.0';
const PLUGIN_ID = 'base14-pi-plugin';
const MCP_FILE = 'scout.json';
const SELECTION_ENTRY = 'scout-selection';
const ORGANIZATION_SECTION = 'scout_organization';
const SERVER_INSTRUCTIONS_SECTION = 'scout_server_instructions';
const SERVER_INSTRUCTIONS_TIMEOUT_MS = 5_000;

const SCOUT_USAGE_GUIDANCE = lines(
  'base14 Scout MCP guidance:',
  '- All Scout MCP tools are read-only and idempotent.',
  '- Timestamps must be RFC 3339 (e.g. 2026-01-08T06:00:00Z).',
  '- Discover schema before querying: use discover_logs before query_logs, discover_spans before query_traces, and discover_metrics before query_metrics.',
  '- Use get_system_health_summary for a single-call overview of active alerts, services, and span latency/error rates.',
  '- Logs and traces queries have short max time windows (typically 15m; wider when filtering selectively by trace_id or a log attribute).',
  '- When querying split production/staging deployments, pass tier ("production" or "staging") or environment explicitly when needed.',
);

const organizationNotice = async (connections: Connections): Promise<string | undefined> => {
  try {
    const selected = await connections.current();
    if (!selected) return undefined;
    const host = endpointHost(selected.profile.endpoint);
    const realm = selected.profile.identity?.realm ?? selected.profile.org ?? 'not yet verified';
    const tierNote = selected.defaultTier ? ` Default tier: ${selected.defaultTier}.` : '';
    return `The selected base14 Scout organization is ${profileLabel(selected.profile)} at ${host}, realm ${realm}.${tierNote} Scout calls target the selected connection only, and each result names its organization. To use another saved organization, switch with scout_config; ask the user to open /scout to sign in or add one. Do not edit credential/config files to switch. Earlier results may belong to a different organization.`;
  } catch {
    return 'The base14 Scout selection is invalid. Ask the user to open /scout; do not fall back to another organization.';
  }
};

const formatServerInstructions = (instructions: string | undefined): string =>
  instructions
    ? `${SCOUT_USAGE_GUIDANCE}\n\nInstructions from the base14 Scout MCP Server:\n${instructions}`
    : SCOUT_USAGE_GUIDANCE;

const serverInstructions = async (connections: Connections, signal: AbortSignal): Promise<string | undefined> => {
  if (signal.aborted) return undefined;
  try {
    const { client } = await connections.connection(signal);
    return formatServerInstructions(await client.instructions(signal));
  } catch {
    return undefined;
  }
};

export default function activate(pi: ExtensionAPI): void {
  const agentDir = resolveAgentDir();
  const connections = new Connections({
    cwd: process.cwd(),
    globalDir: globalScoutDir(agentDir),
    mcpFile: MCP_FILE,
    endpoint: makeConnectionBuilder({ clientId: PLUGIN_ID, version: PLUGIN_VERSION }),
  });
  const deps = { connections };

  const proxyTool = createScoutProxy(deps);
  pi.registerTool(proxyTool);

  const maybeRenderer = (pi as Partial<Pick<ExtensionAPI, 'registerToolRenderer'>>).registerToolRenderer;
  maybeRenderer?.call(pi, createScoutToolRenderer());

  const registry = createScoutToolRegistry(pi, deps, {
    agentDir,
    proxyTool,
    backgroundSyncTimeoutMs: SERVER_INSTRUCTIONS_TIMEOUT_MS,
  });

  const refreshTools = () => {
    void registry
      .ensureDiscoveryActive()
      .then(() => {
        registry.startBackgroundSync();
      })
      .catch(() => undefined);
  };

  connections.onReset = async () => {
    registry.hideAll();
  };
  connections.onSelection = (profileId) => {
    pi.appendEntry(SELECTION_ENTRY, { profileId });
  };

  const restore = async (ctx: ExtensionContext) => {
    const entry = [...ctx.sessionManager.getBranch()]
      .reverse()
      .find((item) => item.type === 'custom' && item.customType === SELECTION_ENTRY);
    let saved: string | null | undefined;
    if (entry?.type === 'custom' && isRecord(entry.data)) {
      const value = entry.data.profileId;
      if (typeof value === 'string' || value === null) saved = value;
    }
    registry.resetSessionDefaults();
    await connections.initialize(saved, ctx.isProjectTrusted(), ctx.cwd);
    await registry.ensureDiscoveryActive(ctx);
    registry.startBackgroundSync();
  };

  pi.on('session_start', async (_event, ctx) => {
    await restore(ctx);
  });
  pi.on('session_tree', async (_event, ctx) => {
    await restore(ctx);
  });
  pi.on('session_shutdown', async () => {
    registry.hideAll();
    await connections.close();
  });

  pi.on('before_agent_start', async ({ systemPromptOptions: { sections } }, ctx) => {
    const promptBudget = AbortSignal.timeout(SERVER_INSTRUCTIONS_TIMEOUT_MS);
    await registry.beforeAgentStart(sections, ctx, promptBudget);
    const [notice, instructions] = await Promise.all([
      organizationNotice(connections),
      registry.instructions !== undefined
        ? Promise.resolve(formatServerInstructions(registry.instructions))
        : serverInstructions(connections, promptBudget),
    ]);
    if (notice) sections[ORGANIZATION_SECTION] = notice;
    if (instructions) sections[SERVER_INSTRUCTIONS_SECTION] = instructions;
    else if (notice) sections[SERVER_INSTRUCTIONS_SECTION] = SCOUT_USAGE_GUIDANCE;
  });

  pi.on('tool_call', (event, ctx) => registry.beforeToolCall(event, ctx));
  pi.registerTool(createScoutConfig(deps, refreshTools));
  registerScoutCommands(pi, deps, refreshTools);
}
