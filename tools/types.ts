import { Type } from 'typebox';
import type { AgentToolResult, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Connections } from '../connections.js';

export type ToolDeps = { connections: Connections };

export interface TargetOrganization {
  id: string;
  label: string;
  endpoint: string;
  host: string;
  realm: string;
  region?: string;
}

export const formatOrganizationBanner = (target: TargetOrganization): string => {
  const regionPart = target.region ? ` (${target.region})` : '';
  return `Scout organization: ${target.label}${regionPart} · realm ${target.realm} · ${target.host}`;
};

export interface ProxyToolCatalogEntry {
  name: string;
  description: string;
  inputSchema: Tool['inputSchema'];
}

export const proxyParameters = Type.Object({
  list: Type.Optional(Type.Boolean({ description: 'List available Scout MCP tools and their schemas.' })),
  query: Type.Optional(
    Type.String({
      description:
        'Optional space-separated keywords. When listing, only tools whose name or description match every keyword (case-insensitive) are returned. Passing `query` alone implies list mode.',
    }),
  ),
  tool: Type.Optional(Type.String({ description: 'Name of the Scout tool to call (from list).' })),
  args: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: 'Arguments object for the tool.' })),
});

export type ProxyDetails = { profile?: TargetOrganization } & (
  | { state: 'not-setup' }
  | { state: 'bad-input' }
  | { state: 'listed'; count: number; total: number; query?: string; tools: ProxyToolCatalogEntry[] }
  | { state: 'error'; tool?: string }
  | {
      state: 'called';
      tool: string;
      isError: boolean;
      structuredContent?: CallToolResult['structuredContent'];
    }
);

export type ProxyToolResult = AgentToolResult<ProxyDetails>;
export type ProxyToolDefinition = ToolDefinition<typeof proxyParameters, ProxyDetails>;
