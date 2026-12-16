// Resolves the global location where the plugin stores cross-project state
// (saved Scout connections and OAuth credentials). Honors Pi's
// `PI_CODING_AGENT_DIR` override and keeps everything under a `scout/` subdir.

import { homedir } from 'node:os';
import { join } from 'node:path';

export const resolveAgentDir = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string => {
  const override = env.PI_CODING_AGENT_DIR;
  return override && override.length > 0 ? override : join(home, '.pi', 'agent');
};

export const globalScoutDir = (agentDir: string): string => join(agentDir, 'scout');
