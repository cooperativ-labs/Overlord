// Scripted Anthropic Messages API for the shipped inline-subagent reminder probe (coo:1574.v5sp).
// The probe tests Claude Code's hook handling, not the model, so every reply is fixed.
// The main conversation spawns the workers named in WORKERS ("name:request:mode,...") with
// the Agent tool. Each worker conversation follows its mode:
//   forget   attach, report without delivering; after the reminder, deliver and report
//   ignore   attach, report; after the reminder, report again without delivering
//   delivers attach, deliver, report
//   none     report at once (an unrelated subagent that never attached)
//   bash     like forget, but attach with `ovld protocol attach --execution-request-id` in Bash
// Attach and deliver use the fake `overlord` MCP server (mcp__overlord__*).
const http = require('http');
const fs = require('fs');
const LOG = process.env.API_LOG;
const WORKERS = (process.env.WORKERS || '')
  .split(',')
  .filter(Boolean)
  .map(spec => {
    const [name, request, mode] = spec.split(':');
    return { name, request, mode };
  });
let seq = 0;

function textOf(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).map(c => c.text || '').join(' ');
}

function decide(j) {
  const msgs = j.messages || [];
  const first = textOf(msgs[0]);
  const all = JSON.stringify(msgs);
  const tools = (j.tools || []).map(t => t.name);
  const worker = WORKERS.find(w => first.includes(`WORKER ${w.name} `));
  if (worker) {
    const { name, request, mode } = worker;
    const attached = all.includes(`sess_${request}`);
    const delivered = new RegExp(`delivered[^A-Za-z0-9]{1,8}sess_${request}`).test(all);
    const reminded = all.includes('[Overlord] You attached to inline request');
    const say = text => ({ type: 'text', text });
    const mcp = (tool, input) => ({ type: 'tool_use', name: `mcp__overlord__${tool}`, input });
    const deliver = mcp('overlord_deliver_session', {
      sessionKey: `sess_${request}`,
      summary: 'done'
    });
    if (mode === 'none') return [say(`${name} report: unrelated work done`)];
    if (!attached) {
      if (mode === 'bash')
        return [
          {
            type: 'tool_use',
            name: 'Bash',
            input: {
              command: `ovld protocol attach --mission-id coo:1 --execution-request-id ${request} --agent claude`,
              description: 'attach'
            }
          }
        ];
      return [mcp('overlord_attach_session', { missionId: 'coo:1', executionRequestId: request })];
    }
    if (mode === 'delivers' && !delivered) return [deliver];
    if ((mode === 'forget' || mode === 'bash') && reminded && !delivered) return [deliver];
    if (delivered) return [say(`${name} report: delivered ${request}`)];
    return [say(`${name} report: work done${reminded ? ', still not delivering' : ''}`)];
  }
  // Main conversation.
  const agentTool = tools.find(t => t === 'Agent' || t === 'Task');
  if (agentTool && !all.includes('tool_result'))
    return WORKERS.map(w => ({
      type: 'tool_use',
      name: agentTool,
      input: {
        description: `worker ${w.name}`,
        prompt: `WORKER ${w.name} request=${w.request} mode=${w.mode}. Do the work.`,
        subagent_type: 'general-purpose'
      }
    }));
  return [{ type: 'text', text: 'MAIN DONE' }];
}

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: 10 }));
      }
      const j = JSON.parse(body || '{}');
      let blocks = decide(j);
      blocks = blocks.map(b => (b.type === 'tool_use' ? { ...b, id: `toolu_gate_${++seq}` } : b));
      const toolNames = (j.tools || []).map(t => t.name).join(',');
      fs.appendFileSync(
        LOG,
        JSON.stringify({
          first: textOf((j.messages || [])[0]).slice(0, 60),
          tools: toolNames.slice(0, 200),
          out: blocks.map(b =>
            b.type === 'text' ? b.text : `${b.name} ${JSON.stringify(b.input).slice(0, 120)}`
          )
        }) + '\n'
      );
      const stop = blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      const id = 'msg_' + ++seq;
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            id,
            type: 'message',
            role: 'assistant',
            model: j.model,
            content: blocks,
            stop_reason: stop,
            usage: { input_tokens: 10, output_tokens: 5 }
          })
        );
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (t, d) => res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
      ev('message_start', {
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: j.model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      });
      blocks.forEach((b, index) => {
        if (b.type === 'text') {
          ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
          ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } });
        } else {
          ev('content_block_start', {
            index,
            content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} }
          });
          ev('content_block_delta', {
            index,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) }
          });
        }
        ev('content_block_stop', { index });
      });
      ev('message_delta', {
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: 5 }
      });
      ev('message_stop', {});
      res.end();
    });
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
