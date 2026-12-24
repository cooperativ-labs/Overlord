import { parseArgs } from '../args.js';
import { type CliRuntime } from '../runtime.js';

export type JsonRecord = Record<string, unknown>;

export { asRecord } from '../records.js';

export interface ManagementCommand {
  runtime: CliRuntime;
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
  rest: string[];
}
