import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import open from 'open';
import type { AuthorizationAttempt } from './oauth-provider.js';

export type LoginCallback = AuthorizationAttempt & {
  code: Promise<string>;
  close(): Promise<void>;
};

export const DEFAULT_OAUTH_CALLBACK_PORT = 19877;

export const callbackPort = (env: NodeJS.ProcessEnv = process.env): number => {
  const raw = env.SCOUT_OAUTH_CALLBACK_PORT;
  const port = raw === undefined || raw === '' ? DEFAULT_OAUTH_CALLBACK_PORT : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SCOUT_OAUTH_CALLBACK_PORT.');
  }
  return port;
};

// Bind the local callback server before opening a browser, and own all
// resources for exactly one login attempt.
export const startLoginCallback = async (
  signal?: AbortSignal,
  port = callbackPort(),
  openBrowser: (url: string) => Promise<unknown> = open,
): Promise<LoginCallback> => {
  signal?.throwIfAborted();
  const cancellation = new AbortController();
  const combinedSignal = AbortSignal.any([cancellation.signal, ...(signal ? [signal] : [])]);
  let timedOut = false;
  const state = randomBytes(32).toString('hex');

  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  void code.catch(() => undefined);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400).end('Invalid OAuth state.');
      return;
    }
    if (url.searchParams.has('error')) {
      res.writeHead(400).end('Scout sign-in was not completed. Return to Pi.');
      rejectCode(new Error('Scout authorization was declined.'));
      return;
    }
    const value = url.searchParams.get('code');
    if (!value) {
      res.writeHead(400).end('Missing authorization code.');
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      .end('Authorization received. Return to Pi to finish verifying your Scout connection.');
    resolveCode(value);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Scout OAuth callback server did not bind.');
  }

  const abort = () => {
    rejectCode(
      new Error(timedOut ? 'Scout sign-in timed out. Open /scout to try again.' : 'Scout sign-in cancelled.'),
    );
    server.closeAllConnections();
    server.close();
  };

  combinedSignal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    cancellation.abort();
  }, 5 * 60_000);
  timeout.unref();
  server.on('error', rejectCode);
  if (combinedSignal.aborted) abort();

  return {
    state,
    signal: combinedSignal,
    code,
    redirectUrl: `http://localhost:${String(address.port)}/callback`,
    async open(url) {
      combinedSignal.throwIfAborted();
      await openBrowser(url.toString());
    },
    async close() {
      clearTimeout(timeout);
      combinedSignal.removeEventListener('abort', abort);
      cancellation.abort();
      rejectCode(new Error('Scout login attempt closed.'));
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          }),
        );
      }
    },
  };
};
