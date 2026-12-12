import { createHarnessWriter } from './writer.js';

/**
 * The app-server adapter is driven by the CLI's own control plane, so setup only writes managed
 * files. Codex hooks and permissions belong to the `codex` writer.
 */
export const codexAppServerWriter = createHarnessWriter({ agentKey: 'codex-app-server' });
