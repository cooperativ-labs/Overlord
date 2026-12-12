import { overlordMcpToolCatalog } from '../../../../packages/contract/src/mcp-tools.ts';
import { DEFAULT_AGENT } from './config.mjs';

/** The shared catalog, projected for the local surface. Edit tool schemas there, never here. */
const catalog = overlordMcpToolCatalog({ defaultAgent: DEFAULT_AGENT });

// `outputSchema` is omitted: the shim forwards Protocol output unchanged (some subcommands return
// bare arrays), and a declared object output schema would make strict MCP clients reject those
// results. The hosted server wraps non-object results instead (see `jsonText` in mcp/dispatch.ts).
export const tools = catalog.map(entry => {
  const tool = { ...entry };
  delete tool.outputSchema;
  delete tool.protocol;
  return tool;
});
export const protocolBindings = new Map(
  catalog.flatMap(({ name, protocol }) => (protocol ? [[name, protocol]] : []))
);
