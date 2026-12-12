import { createHarnessWriter } from './writer.js';

/** PI discovers the installed extension and skills itself, so setup only writes managed files. */
export const piWriter = createHarnessWriter({ agentKey: 'pi' });
