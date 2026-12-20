// Minimal stdio MCP server for the Claude hook disconnect probe. After it answers the first
// call to EXIT_AFTER it loses the session: MODE=dead exits and refuses every restart, MODE=hang
// stays connected but never answers again. Every call is logged to PROBE_LOG.
const fs = require('fs');
const log = m =>
  fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify({ t: Date.now(), ...m }) + '\n');
const exitAfter = process.env.EXIT_AFTER || '';
const tools = ['hook_user_prompt_submit', 'hook_post_tool_use', 'hook_stop'];
const marker = process.env.PROBE_LOG + '.dead';
const mode = process.env.MODE || 'dead';
if (mode === 'dead' && fs.existsSync(marker)) {
  log({ refused: process.pid });
  process.exit(1);
}
let hung = false;
let buf = '';
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const reply = result =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    if (msg.method === 'initialize')
      reply({
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'probe', version: '1' }
      });
    else if (msg.method === 'tools/list')
      reply({
        tools: tools.map(name => ({
          name,
          description: name,
          inputSchema: { type: 'object', additionalProperties: true }
        }))
      });
    else if (msg.method === 'tools/call' && hung) {
      log({ ignored: msg.params.name });
    } else if (msg.method === 'tools/call') {
      log({ call: msg.params.name, pid: process.pid });
      reply({ content: [{ type: 'text', text: '{}' }] });
      if (msg.params.name === exitAfter) {
        if (mode === 'hang') {
          hung = true;
          log({ hanging: true });
        } else {
          fs.writeFileSync(marker, '1');
          log({ exiting: true });
          process.exit(0);
        }
      }
    } else if (msg.id !== undefined) reply({});
  }
});
log({ started: process.pid });
