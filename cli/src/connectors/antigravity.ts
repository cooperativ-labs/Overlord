import { antigravityHookVersionWarnings, detectAgyVersion } from '../antigravity-hooks.js';

import { createHarnessWriter, type HarnessBinary } from './writer.js';

function versionWarnings({ binaryName, binaryFound }: HarnessBinary): string[] {
  return binaryFound ? antigravityHookVersionWarnings(detectAgyVersion(binaryName)) : [];
}

export const antigravityWriter = createHarnessWriter({
  agentKey: 'antigravity',
  loadsWholeTree: true,
  configure: versionWarnings,
  inspect: context => ({ warnings: versionWarnings(context) })
});
