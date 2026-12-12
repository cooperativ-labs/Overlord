import { PROTOCOL_COMMANDS } from './generated/protocol-flags.js';

export type ProtocolCommandDefinition = {
  transport: 'protocol' | 'cli-local';
  summary: string;
  /** Each group requires one of its alternatives. */
  requiredFlags: readonly (readonly string[])[];
  optionalFlags: readonly string[];
  cliOnlyFlags: readonly string[];
  /** Allowed wire flags, or the documented local flags for a CLI-local command. */
  flags: readonly string[];
  /** File-backed input flags. Output paths remain ordinary flag values. */
  fileFlags: readonly string[];
  requiresSessionKey: boolean;
  cliCacheOptionalSessionKey: boolean;
  cliObjectiveScope: boolean;
};

const wireCommands = Object.entries(PROTOCOL_COMMANDS).filter(
  ([, command]) => command.transport === 'protocol'
);

export const PROTOCOL_FLAGS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  wireCommands.map(([name, command]) => [name, command.flags])
);

export const PROTOCOL_CLI_ONLY_FLAGS: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    wireCommands.flatMap(([name, command]) =>
      command.cliOnlyFlags.length > 0 ? [[name, command.cliOnlyFlags]] : []
    )
  );

export { PROTOCOL_COMMANDS };
