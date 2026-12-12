import { parseArgs } from '../args.js';
import { type CliRuntime } from '../runtime.js';

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' ? (value as JsonRecord) : {};
}

export interface ManagementCommand {
  runtime: CliRuntime;
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
  rest: string[];
}
