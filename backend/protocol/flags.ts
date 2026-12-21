import { type Permission } from '@overlord/auth';
import { type ProtocolRequestBody } from '@overlord/contract';

import { type ServiceContext } from '../../packages/core/service/context.ts';
import { ATTACH_CONNECTION_METHODS } from '../../packages/core/service/protocol.ts';
import { ApiError } from '../errors.ts';

import { readProtocolAddress } from './addressing.ts';

// ---- Protocol request envelope and flag helpers --------------------------
//
// Shared by the dispatcher in backend/protocol.ts and every subcommand group
// under ./protocol/. This module imports nothing from either, so a group module
// never has to reach back through the dispatcher for its helpers.

/** Envelope posted by the CLI's `runProtocolCommand` (generated from contract/api/openapi.yaml). */
export type { ProtocolRequestBody };

export type Handler = (
  ctx: ServiceContext,
  body: ProtocolRequestBody,
  channel: 'cli' | 'mcp'
) => unknown;

/**
 * A subcommand declares its RBAC permission and project automation admission.
 * Dispatch enforces non-null permissions unless the handler owns that gate.
 * When both address flags are supplied, dispatch validates their relationship
 * unless the command is addressed by objective alone. `privateResponse` marks
 * responses that carry coordinator or mailbox state; the HTTP route answers
 * them `Cache-Control: private, no-store` (always, or when the predicate holds).
 */
export type SubcommandEntry = {
  handler: Handler;
  permission: Permission | null;
  projectAutomation: 'denied' | 'admitted' | 'admitted-with-project-id';
  dispatchGate?: 'permission' | 'handler';
  addressing?: 'mission-and-objective' | 'objective-only';
  privateResponse?: true | ((body: ProtocolRequestBody) => boolean);
};

/** A group of subcommands, spread into the dispatch table in backend/protocol.ts. */
export type SubcommandTable = Record<string, SubcommandEntry>;

function flagsOf(body: ProtocolRequestBody): Record<string, string | boolean> {
  return body.flags ?? {};
}

/** String value of a `--flag value` pair, or undefined for absent/boolean flags. */
export function strFlag(body: ProtocolRequestBody, name: string): string | undefined {
  const value = flagsOf(body)[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Optional `--connection-method cli|mcp` (default cli). MCP servers send `mcp`
 * so `agentInstructions` names MCP tools and payload fields instead of CLI flags.
 */
export function connectionMethodFlag(body: ProtocolRequestBody): string | undefined {
  const value = strFlag(body, '--connection-method');
  if (value === undefined) return undefined;
  if (!(ATTACH_CONNECTION_METHODS as readonly string[]).includes(value)) {
    throw new ApiError(
      400,
      `--connection-method must be one of: ${ATTACH_CONNECTION_METHODS.join(', ')}`,
      undefined,
      'invalid_input'
    );
  }
  return value;
}

/** True when a boolean flag is present (`--flag` or `--flag true`). */
export function boolFlag(body: ProtocolRequestBody, name: string): boolean {
  const value = flagsOf(body)[name];
  return value === true || value === 'true';
}

/**
 * Optional tri-state boolean from `--flag` / `--no-flag` / `--flag true|false`.
 * `--no-flag` wins when both are present.
 */
export function optionalBoolFlag({
  body,
  name,
  negatedName
}: {
  body: ProtocolRequestBody;
  name: string;
  negatedName: string;
}): boolean | undefined {
  if (boolFlag(body, negatedName)) return false;
  return optionalBooleanFlag(body, name, () => new ApiError(400, `${name} must be true or false`));
}

/**
 * Tri-state boolean from `--flag` / `--flag true|false`: undefined when absent,
 * and `invalid()` thrown for any other value.
 */
export function optionalBooleanFlag(
  body: ProtocolRequestBody,
  name: string,
  invalid: () => ApiError
): boolean | undefined {
  const value = flagsOf(body)[name];
  if (value === undefined) return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw invalid();
}

/** True when the flag appears at all, regardless of value. */
export function hasFlag(body: ProtocolRequestBody, name: string): boolean {
  return name in flagsOf(body);
}

/**
 * Resolve text supplied either inline (`--summary "..."`) or via the file
 * variant (`--summary-file -`). The CLI streams file contents in the `fileInputs`
 * envelope, so any presence of the file flag means "use that payload" — this is
 * how the contract avoids shell-quoting failures for special characters.
 */
export function resolveInput(
  body: ProtocolRequestBody,
  valueFlag: string,
  fileFlag: string
): string | undefined {
  const direct = strFlag(body, valueFlag);
  if (direct !== undefined) return direct;
  if (hasFlag(body, fileFlag)) {
    const payload = body.fileInputs?.[fileFlag];
    if (payload === undefined) {
      throw new ApiError(400, `Missing file input for ${fileFlag}`, undefined, 'invalid_input');
    }
    return payload;
  }
  return undefined;
}

/**
 * `resolveInput` for an inline flag and its file flag that exclude each other.
 * Checks in order: a non-string inline value (`invalid('type')`), both flags
 * present (`invalid('both')`), then resolves the input.
 */
export function exclusiveTextInput(
  body: ProtocolRequestBody,
  inlineFlag: string,
  fileFlag: string,
  invalid: (reason: 'type' | 'both') => ApiError
): string | undefined {
  const flags = flagsOf(body);
  if (flags[inlineFlag] !== undefined && typeof flags[inlineFlag] !== 'string') {
    throw invalid('type');
  }
  if (flags[inlineFlag] !== undefined && flags[fileFlag] !== undefined) throw invalid('both');
  return resolveInput(body, inlineFlag, fileFlag);
}

/**
 * The trimmed coordinator key from `--coordinator-key` or `--coordinator-key-file`.
 * A blank key comes back as '' so each caller applies its own blank policy.
 */
export function coordinatorKeyInput(
  body: ProtocolRequestBody,
  invalid: (reason: 'type' | 'both') => ApiError
): string | undefined {
  return exclusiveTextInput(body, '--coordinator-key', '--coordinator-key-file', invalid)?.trim();
}

/** Native session id: explicit flag wins, else the CLI's resolved value. */
export function externalSessionId(body: ProtocolRequestBody): string | null | undefined {
  const flag = strFlag(body, '--external-session-id');
  if (flag !== undefined) return flag;
  return body.externalSessionId ?? undefined;
}

export function requireFlag(body: ProtocolRequestBody, name: string): string {
  return requireFlagValue(strFlag(body, name), name);
}

export function requireFlagValue(value: string | null | undefined, name: string): string {
  if (!value?.trim()) {
    throw new ApiError(400, `Missing required flag: ${name}`);
  }
  return value;
}

/**
 * The mission reference for a subcommand, derived from `--objective-id` when the
 * caller supplied only that.
 *
 * An objective display id spells its parent mission (`coo:756.k7xm` -> `coo:756`),
 * so an agent that has been handed one identifier can address every subcommand
 * with it. The CLI derives this client-side too, but hosted MCP and any direct
 * REST caller reach this handler with an untouched body, so the derivation has
 * to exist on both sides. An objective UUID names no mission, so it cannot
 * stand in for one.
 */
export function missionRefFlag(body: ProtocolRequestBody): string {
  const { missionRef } = readProtocolAddress(body);
  if (missionRef) return missionRef;

  throw new ApiError(
    400,
    'Missing required flag: --mission-id (pass it, or an objective display id such as coo:756.k7xm as --objective-id)'
  );
}

/** Session key required by lifecycle and session-scoped commands. */
export function sessionKeyFlag(body: ProtocolRequestBody): string {
  return requireFlagValue(readProtocolAddress(body).sessionKey, '--session-key');
}

/** Optional objective reference (UUID or `{mission.display_id}.{display_key}`). */
export function objectiveRefFlag(body: ProtocolRequestBody): string | null {
  return readProtocolAddress(body).objectiveRef;
}

/** Parse a JSON flag supplied inline (`--x-json`) or through its per-flag file payload. */
export function parseJsonInput<T>(
  body: ProtocolRequestBody,
  jsonFlag: string,
  fileFlag: string
): T | undefined {
  const raw = resolveInput(body, jsonFlag, fileFlag);
  if (raw === undefined || raw.trim() === '') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new ApiError(
      400,
      `Invalid JSON for ${jsonFlag}`,
      err instanceof Error ? err.message : undefined
    );
  }
}

export function parseJsonArrayInput<T>(
  body: ProtocolRequestBody,
  jsonFlag: string,
  fileFlag: string,
  label: string
): T[] | undefined {
  const input = parseJsonInput<unknown>(body, jsonFlag, fileFlag);
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) {
    throw new ApiError(400, `${label} must be a JSON array`, undefined, 'invalid_input');
  }
  return input as T[];
}

export function parseJsonObjectInput(
  body: ProtocolRequestBody,
  jsonFlag: string,
  fileFlag: string,
  label: string
): Record<string, unknown> | undefined {
  const input = parseJsonInput<unknown>(body, jsonFlag, fileFlag);
  if (input === undefined) return undefined;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ApiError(400, `${label} must be a JSON object`, undefined, 'invalid_input');
  }
  return input as Record<string, unknown>;
}

export function integerFlag(
  body: ProtocolRequestBody,
  name: string,
  options: { min?: number; max?: number; fallback?: number } = {}
): number | undefined {
  const value = strFlag(body, name);
  if (value === undefined) return options.fallback;
  const parsed = Number(value);
  if (
    !/^-?\d+$/.test(value) ||
    !Number.isSafeInteger(parsed) ||
    (options.min !== undefined && parsed < options.min) ||
    (options.max !== undefined && parsed > options.max)
  ) {
    throw new ApiError(400, `${name} must be a valid integer`, undefined, 'invalid_input');
  }
  return parsed;
}
