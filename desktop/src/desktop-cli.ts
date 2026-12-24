import { createCliResolver } from './cli-resolver.js';
import { bundledCliEntry } from './paths.js';

/** The app's shared answer to "which `ovld` do we run?". */
export const desktopCliResolver = createCliResolver({ bundledEntry: bundledCliEntry });
