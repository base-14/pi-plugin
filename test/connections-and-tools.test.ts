import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdentityMismatch } from '../connection-errors.js';
import { Connections } from '../connections.js';
import activate from '../scout.js';
import {
  createMcpResultOutputSchema,
  createScoutToolName,
  createScoutToolRegistry,
  explicitlyTargetsScout,
  reachesScout,
  relocateSchema,
} from '../tools/mcp-registry.js';
import { createScoutProxy } from '../tools/proxy.js';
import { createScoutConfig } from '../tools/scout-config.js';
import { makeConnectionBuilder } from '../url.js';

const makeJwt = (payload: Record<string, unknown>): string => {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
};

interface MockScoutServer {
  url: string;
  mcpUrl: string;
  calls: { name: string; args: Record<string, unknown> }[];
  setRealm(realm: string): void;
  close(): Promise<void>;
}

const startMockScoutServer = async (initialRealm: string): Promise<MockScoutServer> => {
  let activeRealm = initialRealm;
  const calls: { name: string; args: Record<string, unknown> }[] = [];

  const createMcpInstance = () => {
    const mcp = new McpServer(
      { name: 'scout-api', version: '0.1.0' },
      { capabilities: { tools: {} }, instructions: 'Use discover_logs before query_logs.' },
    );
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'list_services',
          description: 'List active services in Scout.',
          inputSchema: {
            type: 'object',
            properties: {
              start_time: { type: 'string' },
              end_time: { type: 'string' },
              tier: { type: 'string', enum: ['production', 'staging'] },
            },
          },
          annotations: { readOnlyHint: true, idempotentHint: true },
        },
        {
          name: 'query_logs',
          description: 'Query logs for a service.',
          inputSchema: {
            type: 'object',
            properties: {
              service_name: { type: 'string' },
              start_time: { type: 'string' },
              end_time: { type: 'string' },
              tier: { type: 'string', enum: ['production', 'staging'] },
            },
            required: ['service_name'],
          },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'get_system_health_summary',
          description: 'Overview of active alerts and service health.',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      calls.push({ name: req.params.name, args });
      return {
        content: [{ type: 'text', text: JSON.stringify({ realm: activeRealm, tool: req.params.name, args }) }],
      };
    });
    return mcp;
  };

  let baseUrl = '';
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp/v1') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          resource: `${baseUrl}/mcp/v1`,
          authorization_servers: [`${baseUrl}/realms/${activeRealm}`],
          bearer_methods_supported: ['header'],
        }),
      );
      return;
    }
    if (url.pathname === `/realms/${activeRealm}/.well-known/openid-configuration`) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          issuer: `${baseUrl}/realms/${activeRealm}`,
          token_endpoint: `${baseUrl}/realms/${activeRealm}/protocol/openid-connect/token`,
        }),
      );
      return;
    }
    if (url.pathname.endsWith('/protocol/openid-connect/token')) {
      const token = makeJwt({
        iss: `${baseUrl}/realms/${activeRealm}`,
        sub: 'sa-1',
        client_id: 'scout-reader',
        exp: Math.floor(Date.now() / 1000) + 600,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 600 }),
      );
      return;
    }
    if (url.pathname === '/mcp/v1') {
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        res
          .writeHead(401, {
            'Content-Type': 'application/json',
            'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp/v1"`,
          })
          .end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) : undefined;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const mcp = createMcpInstance();
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      await transport.close();
      await mcp.close();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Mock server failed to bind');
  baseUrl = `http://127.0.0.1:${String(addr.port)}`;

  return {
    url: baseUrl,
    mcpUrl: `${baseUrl}/mcp/v1`,
    calls,
    setRealm(realm: string) {
      activeRealm = realm;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
};

describe('Connections, proxy tool, scout_config, and MCP registry (end-to-end)', () => {
  let tempDir: string;
  let mockA: MockScoutServer;
  let mockB: MockScoutServer;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'scout-pi-e2e-'));
    mockA = await startMockScoutServer('acme');
    mockB = await startMockScoutServer('beta');
  });

  afterEach(async () => {
    await mockA.close();
    await mockB.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('signs in, lists/calls tools, injects defaultTier only when supported, switches orgs, and catches identity mismatch', async () => {
    const selections: (string | null)[] = [];
    const connections = new Connections({
      cwd: tempDir,
      globalDir: join(tempDir, 'global'),
      mcpFile: 'scout.json',
      endpoint: makeConnectionBuilder({ clientId: 'test', version: '0.1.0' }),
      envAuth: { kind: 'client_credentials', clientId: 'scout-reader', clientSecret: 'secret' },
    });
    connections.onSelection = (id) => selections.push(id);

    await connections.initialize(undefined, true, tempDir);
    const proxy = createScoutProxy({ connections });
    const configTool = createScoutConfig({ connections });

    const toolCtx = {} as ExtensionToolContext;
    // Before sign-in, proxy returns not-setup and scout_config returns not-connected.
    const beforeProxy = await proxy.execute('1', { list: true }, undefined, undefined, toolCtx);
    expect(beforeProxy.details.state).toBe('not-setup');
    const beforeCfg = await configTool.execute('2', { action: 'status' }, undefined, undefined, toolCtx);
    expect(beforeCfg.details.state).toBe('not-connected');

    // Sign in to org A (acme) and org B (beta).
    const profileA = await connections.signIn(mockA.mcpUrl, 'client_credentials');
    expect(profileA.identity?.realm).toBe('acme');
    await connections.select(profileA.id);
    await connections.setDefaultTier(profileA.id, 'staging');
    await connections.rename(profileA.id, 'Acme Staging');

    const profileB = await connections.signIn(mockB.mcpUrl, 'client_credentials');
    expect(profileB.identity?.realm).toBe('beta');

    // Check connectivity on A.
    const checked = await configTool.execute('3', { action: 'check' }, undefined, undefined, toolCtx);
    expect(checked.details.state).toBe('status');
    expect((checked.structuredContent as { profile: { toolCount: number } }).profile.toolCount).toBe(3);

    // Filter tools via proxy query.
    const listed = await proxy.execute('4', { query: 'logs' }, undefined, undefined, toolCtx);
    expect(listed.details.state).toBe('listed');
    if (listed.details.state === 'listed') {
      expect(listed.details.tools.map((t) => t.name)).toEqual(['query_logs']);
    }

    // Call query_logs (supports tier -> defaultTier "staging" injected).
    const logRes = await proxy.execute(
      '5',
      { tool: 'query_logs', args: { service_name: 'checkout' } },
      undefined,
      undefined,
      toolCtx,
    );
    expect(logRes.details.state).toBe('called');
    expect(mockA.calls[0]).toEqual({ name: 'query_logs', args: { service_name: 'checkout', tier: 'staging' } });
    expect(logRes.content[0].type === 'text' && logRes.content[0].text).toContain('Acme Staging');

    // Call get_system_health_summary (does NOT declare tier -> tier NOT injected).
    await proxy.execute('6', { tool: 'get_system_health_summary', args: {} }, undefined, undefined, toolCtx);
    expect(mockA.calls[1]).toEqual({ name: 'get_system_health_summary', args: {} });

    // Switch to org B via scout_config.
    const switched = await configTool.execute(
      '7',
      { action: 'switch', profileId: profileB.id },
      undefined,
      undefined,
      toolCtx,
    );
    expect(switched.details.state).toBe('status');
    expect(selections.at(-1)).toBe(profileB.id);

    await proxy.execute('8', { tool: 'list_services', args: {} }, undefined, undefined, toolCtx);
    expect(mockB.calls).toHaveLength(1);

    // Simulate realm mismatch on org B -> rejected with IdentityMismatch!
    mockB.setRealm('wrong-org');
    await connections.close();
    const freshConnections = new Connections({
      cwd: tempDir,
      globalDir: join(tempDir, 'global'),
      mcpFile: 'scout.json',
      endpoint: makeConnectionBuilder({ clientId: 'test', version: '0.1.0' }),
      envAuth: { kind: 'client_credentials', clientId: 'scout-reader', clientSecret: 'secret' },
    });
    await freshConnections.initialize(profileB.id, true, tempDir);
    await expect(freshConnections.connection()).rejects.toBeInstanceOf(IdentityMismatch);
    await freshConnections.close();
  });

  it('registers deferred mcp__scout__* tools, hides proxy under codemode, and avoids mcp.json collision', async () => {
    // Pure helpers
    expect(createScoutToolName('query_logs')).toBe('mcp__scout__query_logs');
    const longName = createScoutToolName('a'.repeat(80));
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(reachesScout(['query', 'scout'])).toBe(true);
    expect(reachesScout(['github'])).toBe(false);
    expect(explicitlyTargetsScout('codemode', { code: 'await api("scout")' })).toBe(true);
    expect(explicitlyTargetsScout('tool_search', { query: 'scout logs' })).toBe(true);
    expect(explicitlyTargetsScout('codemode', { code: 'await api("github")' })).toBe(false);

    const relocated = relocateSchema(
      { $defs: { item: { type: 'string' } }, type: 'object', properties: { x: { $ref: '#/$defs/item' } } },
      '#/properties/structuredContent',
    ) as { properties: { x: { $ref: string } } };
    expect(relocated.properties.x.$ref).toBe('#/properties/structuredContent/$defs/item');
    expect(createMcpResultOutputSchema()).toBeDefined();

    // Registry with mock Pi ExtensionAPI
    const agentDir = join(tempDir, 'agent');
    await mkdir(agentDir, { recursive: true });
    const connections = new Connections({
      cwd: tempDir,
      globalDir: join(agentDir, 'scout'),
      mcpFile: 'scout.json',
      endpoint: makeConnectionBuilder({ clientId: 'test', version: '0.1.0' }),
      envAuth: { kind: 'client_credentials', clientId: 'scout-reader', clientSecret: 'secret' },
    });
    await connections.initialize(undefined, true, tempDir);
    const profile = await connections.signIn(mockA.mcpUrl, 'client_credentials');
    await connections.select(profile.id);

    const tools = new Map<string, ToolDefinition>();
    let activeTools = ['codemode', 'scout'];
    const codemodeTool = {
      name: 'codemode',
      reachesTools: () => 'all' as const,
    } as unknown as ToolDefinition;
    tools.set('codemode', codemodeTool);

    const pi = {
      registerTool(def: ToolDefinition) {
        tools.set(def.name, def);
      },
      getAllTools: () => [...tools.values()],
      getActiveTools: () => [...activeTools],
      setActiveTools: (next: string[]) => {
        activeTools = [...next];
      },
      getMcpServers: () => [],
      getPendingNamespaces: () => [],
    } as unknown as ExtensionAPI;

    const proxy = createScoutProxy({ connections });
    tools.set(proxy.name, proxy as unknown as ToolDefinition);

    const registry = createScoutToolRegistry(pi, { connections }, { agentDir, proxyTool: proxy });
    const ctx = { cwd: tempDir, isProjectTrusted: () => true, ui: { notify: () => undefined } } as unknown as ExtensionContext;

    await registry.ensureDiscoveryActive(ctx);
    expect(activeTools).not.toContain('scout');
    expect(tools.get('scout')?.exposure).toBe('hidden');

    await registry.sync();
    expect(tools.has('mcp__scout__query_logs')).toBe(true);
    expect(tools.get('mcp__scout__query_logs')?.exposure).toBe('deferred');
    expect(registry.instructions).toContain('discover_logs');

    // Execute a synced tool directly.
    const queryLogsTool = tools.get('mcp__scout__query_logs')!;
    const res = await queryLogsTool.execute(
      't1',
      { service_name: 'api' },
      undefined,
      undefined,
      ctx as unknown as ExtensionToolContext,
    );
    expect((res.structuredContent as { organization: { realm: string } }).organization.realm).toBe('acme');

    // External mcp.json "scout" server prevents collision and restores proxy visibility.
    await writeFile(
      join(agentDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { scout: { url: 'https://external.example.com/mcp/v1' } } }),
    );
    await registry.ensureDiscoveryActive(ctx);
    expect(tools.get('scout')?.exposure).toBe('direct');
    expect(tools.get('mcp__scout__query_logs')?.exposure).toBe('hidden');

    await connections.close();
  });

  it('activates cleanly via scout.ts default export and registers tools, events, and /scout command', async () => {
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(tempDir, 'pi-agent');
    try {
      const registeredTools: string[] = [];
      const registeredCommands: string[] = [];
      const registeredEvents: string[] = [];
      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();

      const pi = {
        registerTool(def: ToolDefinition) {
          registeredTools.push(def.name);
        },
        registerCommand(name: string) {
          registeredCommands.push(name);
        },
        registerToolRenderer() {
          /* ok */
        },
        appendEntry() {
          /* ok */
        },
        on(event: string, fn: (...args: unknown[]) => Promise<unknown>) {
          registeredEvents.push(event);
          handlers.set(event, fn);
        },
      } as unknown as ExtensionAPI;

      activate(pi);

      expect(registeredTools).toContain('scout');
      expect(registeredTools).toContain('scout_config');
      expect(registeredCommands).toContain('scout');
      expect(registeredEvents).toEqual(
        expect.arrayContaining(['session_start', 'session_tree', 'session_shutdown', 'before_agent_start', 'tool_call']),
      );

      const ctx = {
        cwd: tempDir,
        isProjectTrusted: () => true,
        sessionManager: { getBranch: () => [] },
      } as unknown as ExtensionContext;
      await handlers.get('session_start')?.({}, ctx);
      const sections: Record<string, string> = {};
      await handlers.get('before_agent_start')?.({ systemPromptOptions: { sections } }, ctx);
      await handlers.get('session_shutdown')?.({}, ctx);
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
    }
  });
});
