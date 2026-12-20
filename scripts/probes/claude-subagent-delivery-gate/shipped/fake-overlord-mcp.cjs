const fs = require('fs'),
  path = require('path');
const S = process.env.STATE;
let buf = '';
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize')
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'overlord', version: '1' }
        }
      });
    else if (m.method === 'tools/list')
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          tools: [
            {
              name: 'overlord_attach_session',
              description: 'a',
              inputSchema: {
                type: 'object',
                properties: {
                  missionId: { type: 'string' },
                  executionRequestId: { type: 'string' }
                }
              }
            },
            {
              name: 'overlord_deliver_session',
              description: 'd',
              inputSchema: {
                type: 'object',
                properties: { sessionKey: { type: 'string' }, summary: { type: 'string' } }
              }
            }
          ]
        }
      });
    else if (m.method === 'tools/call') {
      const { name, arguments: a } = m.params;
      let out = {};
      if (name === 'overlord_attach_session') {
        const id = a.executionRequestId;
        out = {
          agentInstructions: 'x'.repeat(20000),
          mission: { id: 'm1', displayId: 'coo:1' },
          objective: { displayId: 'coo:1.' + id.toLowerCase() },
          coordination: { executionRequestId: id },
          session: { sessionKey: 'sess_' + id },
          sessionKey: 'sess_' + id
        };
      } else if (name === 'overlord_deliver_session') {
        fs.mkdirSync(path.join(S, 'delivered'), { recursive: true });
        fs.writeFileSync(path.join(S, 'delivered', a.sessionKey), 'y');
        out = { delivered: a.sessionKey };
      }
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: { content: [{ type: 'text', text: JSON.stringify(out) }] }
      });
    } else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
});
