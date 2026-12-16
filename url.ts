// MCP connection metadata and URL construction.

export const REFERRER_NAME_HEADER = 'X-Scout-MCP-Referrer-Name';
export const REFERRER_VERSION_HEADER = 'X-Scout-MCP-Referrer-Version';

export type McpConnectionConfig = {
  url: string;
  headers: Record<string, string>;
  version: string;
};

export type ConnectionBuilder = {
  build(endpoint: string): McpConnectionConfig;
};

export const makeConnectionBuilder = (opts: { clientId: string; version: string }): ConnectionBuilder => ({
  build(endpoint) {
    return {
      url: new URL(endpoint).toString(),
      headers: {
        [REFERRER_NAME_HEADER]: opts.clientId,
        [REFERRER_VERSION_HEADER]: opts.version,
      },
      version: opts.version,
    };
  },
});
