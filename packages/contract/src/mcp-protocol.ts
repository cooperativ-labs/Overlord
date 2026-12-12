import { missionDisplayIdFromObjectiveRef } from './objective-ref.js';

type ValueKind =
  | 'text'
  | 'rawText'
  | 'nonBlankText'
  | 'boolean'
  | 'integer'
  | 'positiveInteger'
  | 'truncate'
  | 'array'
  | 'strings'
  | 'object'
  | 'scalar'
  | 'verbatim'
  | 'nonNull';

export type ProtocolArgument = {
  flag?: string;
  kind?: ValueKind;
  required?: boolean;
  error?: string;
  default?: string;
  encoding?: 'json' | 'file' | 'json-file' | 'csv';
  falseFlag?: string;
};

type ArgumentRule = {
  fields: readonly string[];
  min?: number;
  max?: number;
  unless?: string;
  error: string;
};

type FlagValue = string | true;

export type McpProtocolBinding = {
  subcommand: string;
  missionScope?: 'required' | 'optional';
  args?: Record<string, string | ProtocolArgument>;
  flags?: Record<string, FlagValue>;
  rules?: readonly ArgumentRule[];
  payload?: {
    flag: string;
    encoding: 'json' | 'json-file';
    fields: Record<string, ProtocolArgument>;
    deliveryReport?: true;
  };
  alternative?: { when: string; subcommand: string; keep: readonly string[] };
  cliFlagWhenMissing?: { argument: string; flag: string };
  detail?: 'search' | 'run-queue';
};

function readArgument(key: string, value: unknown, argument: ProtocolArgument): unknown {
  let normalized: unknown;
  switch (argument.kind ?? 'text') {
    case 'text':
      normalized = typeof value === 'string' ? value.trim() || undefined : undefined;
      break;
    case 'rawText':
      normalized = typeof value === 'string' ? value : undefined;
      break;
    case 'nonBlankText':
      normalized = typeof value === 'string' && value.trim() ? value : undefined;
      break;
    case 'boolean':
      normalized =
        value === true || (value === false && argument.falseFlag !== undefined) ? value : undefined;
      break;
    case 'integer':
      normalized = Number.isInteger(value) ? value : undefined;
      break;
    case 'positiveInteger':
      normalized =
        typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
      break;
    case 'truncate':
      normalized =
        typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
      break;
    case 'array':
      normalized = Array.isArray(value) ? value : undefined;
      break;
    case 'strings':
      normalized =
        Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;
      break;
    case 'object':
      normalized =
        typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
      break;
    case 'scalar':
      normalized = value === undefined ? undefined : String(value);
      break;
    case 'verbatim':
      normalized = value;
      break;
    case 'nonNull':
      normalized = value ?? undefined;
      break;
  }
  if (normalized !== undefined) return normalized;
  if (argument.default !== undefined) return argument.default;
  if (argument.required || (argument.error && value !== undefined)) {
    throw new Error(argument.error ?? `Missing required argument: ${key}`);
  }
  return undefined;
}

export type McpProtocolCall = {
  subcommand: string;
  body: { flags: Record<string, FlagValue>; fileInputs?: Record<string, string> };
  cliFlags?: Record<string, FlagValue>;
  compact?: 'search' | 'run-queue';
};

/** Build the canonical Protocol body. Transport-specific file handling happens after binding. */
export function bindMcpProtocol(
  binding: McpProtocolBinding,
  args: Record<string, unknown>
): McpProtocolCall {
  const values = new Map<string, unknown>();
  const flags: Record<string, FlagValue> = { ...binding.flags };
  const fileInputs: Record<string, string> = {};
  const writeFlag = (flag: string, value: unknown, encoding?: ProtocolArgument['encoding']) => {
    const text =
      encoding === 'csv'
        ? (value as string[]).join(',')
        : encoding === 'json' || encoding === 'json-file'
          ? JSON.stringify(value)
          : String(value);
    if (encoding === 'file' || encoding === 'json-file') {
      flags[flag] = true;
      fileInputs[flag] = text;
    } else {
      flags[flag] = value === true && encoding === undefined ? true : text;
    }
  };

  if (binding.missionScope) {
    const objectiveId = readArgument('objectiveId', args.objectiveId, {}) as string | undefined;
    const missionId = readArgument('missionId', args.missionId, {}) as string | undefined;
    if (binding.missionScope === 'required' || missionId || objectiveId) {
      const resolved = missionId ?? missionDisplayIdFromObjectiveRef(objectiveId);
      if (!resolved) {
        throw new Error(
          'Missing required argument: missionId (pass it, or an objective display id such as coo:756.k7xm as objectiveId)'
        );
      }
      flags['--mission-id'] = resolved;
      if (objectiveId) flags['--objective-id'] = objectiveId;
    }
  }

  for (const [key, spec] of Object.entries(binding.args ?? {})) {
    const argument = typeof spec === 'string' ? { flag: spec } : spec;
    const value = readArgument(key, args[key], argument);
    if (value !== undefined) values.set(key, value);
  }

  for (const { fields, min = 0, max = fields.length, unless, error } of binding.rules ?? []) {
    if (unless && values.has(unless)) continue;
    const count = fields.filter(key => values.has(key)).length;
    if (count < min || count > max) throw new Error(error);
  }

  const alternative =
    binding.alternative && args[binding.alternative.when] === true
      ? binding.alternative
      : undefined;
  for (const [key, spec] of Object.entries(binding.args ?? {})) {
    if (!values.has(key) || (alternative && !alternative.keep.includes(key))) continue;
    const argument = typeof spec === 'string' ? { flag: spec } : spec;
    const value = values.get(key);
    if (value === false && argument.falseFlag !== undefined) {
      flags[argument.falseFlag] = true;
    } else if (argument.flag) {
      writeFlag(argument.flag, value, argument.encoding);
    }
  }

  if (binding.payload) {
    const { flag, encoding, fields, deliveryReport } = binding.payload;
    const payload = Object.fromEntries(
      Object.entries(fields).flatMap(([key, argument]) => {
        const value = readArgument(key, args[key], argument);
        return value === undefined ? [] : [[key, value]];
      })
    );
    if (Object.keys(payload).length > 0) {
      writeFlag(
        flag,
        deliveryReport ? { deliveryReport: { schemaVersion: 1, agentReport: payload } } : payload,
        encoding
      );
    }
  }

  let compact: McpProtocolCall['compact'];
  if (binding.detail && !values.has('reference')) {
    const detail = readArgument('detail', args.detail, { default: 'compact' });
    if (detail !== 'compact' && detail !== 'full')
      throw new Error("detail must be 'compact' or 'full'");
    if (detail === 'compact') compact = binding.detail;
  }

  const cliOnly = binding.cliFlagWhenMissing;
  return {
    subcommand: alternative?.subcommand ?? binding.subcommand,
    body: Object.keys(fileInputs).length > 0 ? { flags, fileInputs } : { flags },
    ...(cliOnly && !values.has(cliOnly.argument) ? { cliFlags: { [cliOnly.flag]: true } } : {}),
    ...(compact ? { compact } : {})
  };
}
