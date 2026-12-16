import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Box, Container, Text } from '@earendil-works/pi-tui';
import { isRecord, profileLabel } from '../config.js';
import { errorMessage, SignInRequired } from '../connection-errors.js';
import { endpointHost } from '../site.js';
import { lines } from '../text.js';
import {
  formatOrganizationBanner,
  proxyParameters,
  type ProxyDetails,
  type ProxyToolResult,
  type TargetOrganization,
  type ToolDeps,
} from './types.js';

// Single lazy proxy tool for environments without Pi codemode / tool_search.
// Keeps prompt overhead tiny (~200 tokens) regardless of how many upstream
// tools the Scout MCP server exposes.
export const createScoutProxy = ({ connections }: ToolDeps): ToolDefinition<typeof proxyParameters, ProxyDetails> =>
  defineTool<typeof proxyParameters, ProxyDetails>({
    name: 'scout',
    label: 'base14 Scout',
    description: lines(
      'Query the base14 Scout observability MCP server (logs, traces, metrics, service topology, dependencies, alerts, APM, RUM, and system health).',
      'Always call this tool first to discover available Scout tools — use { "list": true } for the full catalog,',
      'or { "query": "<keywords>" } to narrow when intent is clear (e.g. "logs", "traces", "apm", "rum", "alerts"). If a narrow query',
      'returns no useful matches, broaden it or call again with no query. Then invoke a tool with',
      '{ "tool": "<name>", "args": { ... } }. If this returns a not-setup error, ask the user to open /scout to connect.',
    ),
    parameters: proxyParameters,
    renderShell: 'self',
    renderCall() {
      return new Container();
    },
    renderResult(result, options, theme, context) {
      const details = result.details;
      const bgKey = (() => {
        if (context.isPartial) return 'toolPendingBg';
        if (
          context.isError ||
          details.state === 'error' ||
          details.state === 'bad-input' ||
          details.state === 'not-setup' ||
          (details.state === 'called' && details.isError)
        ) {
          return 'toolErrorBg';
        }
        return 'toolSuccessBg';
      })();
      const box = new Box(1, 1, (s) => theme.bg(bgKey, s));

      if (details.profile) {
        box.addChild(new Text(theme.fg('muted', `${details.profile.label} · ${details.profile.host}`), 0, 0));
      }

      if (details.state === 'listed' && !options.expanded) {
        const query = (details.query ?? '').trim();
        const header = query
          ? `Scout tools matching "${query}" (${String(details.count)} of ${String(details.total)})`
          : `Scout tools (${String(details.count)})`;
        box.addChild(new Text(theme.fg('toolTitle', theme.bold(header)), 0, 0));
        if (details.tools.length === 0) {
          box.addChild(new Text(theme.fg('dim', 'No matches. Broaden the query or list all tools.'), 0, 0));
        } else {
          const names = details.tools.map((t) => t.name).join(', ');
          box.addChild(new Text(theme.fg('muted', names), 0, 0));
        }
        return box;
      }

      const textBlocks = result.content.filter((c): c is { type: 'text'; text: string } => c.type === 'text');
      const output = textBlocks.map((c) => c.text.replace(/\r/g, '')).join('\n');
      if (output) {
        box.addChild(new Text(theme.fg('toolOutput', output), 0, 0));
      }
      return box;
    },
    async execute(_toolCallId, params, signal): Promise<ProxyToolResult> {
      try {
        const connection = await connections.connection(signal);
        const { client: mcp, profile, identity, defaultTier } = connection;
        const target: TargetOrganization = {
          id: profile.id,
          label: profileLabel(profile),
          endpoint: profile.endpoint,
          host: endpointHost(profile.endpoint),
          realm: identity.realm,
          ...(profile.region ? { region: profile.region } : {}),
        };

        const outcome = await (async (): Promise<ProxyToolResult> => {
          if (params.list || params.query !== undefined || (!params.tool && !params.args)) {
            try {
              const tools = await mcp.listTools(signal);
              const toolCatalog = tools.map((t) => ({
                name: t.name,
                description: t.description ?? '',
                inputSchema: t.inputSchema,
              }));
              const terms = (params.query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
              const matched =
                terms.length === 0
                  ? toolCatalog
                  : toolCatalog.filter((t) => {
                      const haystack = `${t.name}\n${t.description}`.toLowerCase();
                      return terms.every((term) => haystack.includes(term));
                    });
              const header =
                terms.length === 0
                  ? `Available Scout tools (${String(tools.length)}):`
                  : `Scout tools matching "${params.query ?? ''}" (${String(matched.length)} of ${String(tools.length)}):`;
              const followUp =
                matched.length === 0
                  ? 'No tools matched. Broaden the query or call again with no query to see the full catalog.'
                  : 'Call the scout tool again with { "tool": "<name>", "args": { ... } } to invoke one.';
              return {
                content: [{ type: 'text', text: lines(header, JSON.stringify(matched, undefined, 2), '', followUp) }],
                details: {
                  state: 'listed',
                  count: matched.length,
                  total: tools.length,
                  query: params.query,
                  tools: matched,
                },
              };
            } catch (error) {
              return {
                content: [{ type: 'text', text: `Failed to list Scout tools: ${errorMessage(error)}` }],
                details: { state: 'error' },
              };
            }
          }

          if (!params.tool) {
            return {
              content: [
                { type: 'text', text: 'Provide either { "list": true } or { "tool": "<name>", "args": { ... } }.' },
              ],
              details: { state: 'bad-input' },
            };
          }

          try {
            let args = isRecord(params.args) ? { ...params.args } : undefined;
            if (defaultTier && args?.tier === undefined) {
              const tools = await mcp.listTools(signal);
              const match = tools.find((entry) => entry.name === params.tool);
              const props = isRecord(match?.inputSchema) && isRecord(match.inputSchema.properties)
                ? match.inputSchema.properties
                : undefined;
              if (props && 'tier' in props) {
                args = { ...(args ?? {}), tier: defaultTier };
              }
            }

            const result = await mcp.callTool(params.tool, args, signal);
            const text = result.content.map((c) => (c.type === 'text' ? c.text : JSON.stringify(c))).join('\n');
            return {
              content: [{ type: 'text', text }],
              ...(result.isError ? { isError: true } : {}),
              details: {
                state: 'called',
                tool: params.tool,
                isError: result.isError ?? false,
                structuredContent: result.structuredContent,
              },
            };
          } catch (error) {
            return {
              content: [{ type: 'text', text: `Scout tool "${params.tool}" failed: ${errorMessage(error)}` }],
              isError: true,
              details: { state: 'error', tool: params.tool },
            };
          }
        })();

        return {
          ...outcome,
          content: [{ type: 'text', text: formatOrganizationBanner(target) }, ...outcome.content],
          details: { ...outcome.details, profile: target },
        };
      } catch (error) {
        const state = error instanceof SignInRequired ? 'not-setup' : 'error';
        return {
          content: [{ type: 'text', text: errorMessage(error) }],
          isError: true,
          details: { state },
        };
      }
    },
  });
