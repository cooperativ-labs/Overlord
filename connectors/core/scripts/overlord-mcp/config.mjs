export const OVLD_BIN = process.env.OVLD_BIN?.trim() || 'ovld';
/** Rendered per adapter by cli/src/connector-core-render.ts. */
export const DEFAULT_AGENT = '__OVERLORD_ADAPTER_KEY__';
/**
 * `--hooks` serves only the harness hook tools (see hooks.mjs) and lists no tools, so
 * the model never sees them. Without it the shim is the model-facing Overlord tool server.
 */
export const HOOKS_MODE = process.argv.slice(2).includes('--hooks');
