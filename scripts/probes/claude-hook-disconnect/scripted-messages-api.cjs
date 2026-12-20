// Scripted Anthropic Messages API stand-in for the Claude hook disconnect probe.
// The probe tests Claude Code's client-side hook handling, not the model, so the replies are
// fixed: turn 1 asks for one Bash call and then answers DONE1; turn 2 answers DONE2.
const http = require('http');
const fs = require('fs');
const LOG = process.env.API_LOG;
http
  .createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      fs.appendFileSync(LOG, req.method + ' ' + req.url + '\n');
      if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: 10 }));
      }
      const j = JSON.parse(body || '{}');
      const msgs = j.messages || [];
      const last = msgs[msgs.length - 1] || {};
      const content = Array.isArray(last.content)
        ? last.content
        : [{ type: 'text', text: String(last.content || '') }];
      const text = content
        .filter(c => c.type === 'text')
        .map(c => c.text)
        .join(' ');
      const hasToolResult = content.some(c => c.type === 'tool_result');
      const hasTools = (j.tools || []).some(t => t.name === 'Bash');
      let block;
      const all = JSON.stringify(msgs).replace(/\\n/g, ' ');
      const m = all.match(/run exactly: (.*?) \. Then/);
      if (all.includes('only the word DONE2')) block = { type: 'text', text: 'DONE2' };
      else if (hasToolResult || all.includes('"tool_result"'))
        block = { type: 'text', text: 'DONE1' };
      else if (hasTools && m)
        block = {
          type: 'tool_use',
          id: 'toolu_probe_' + Date.now(),
          name: 'Bash',
          input: { command: m[1], description: 'probe' }
        };
      else block = { type: 'text', text: 'ok' };
      fs.appendFileSync(LOG, '  -> ' + block.type + (block.text ? ' ' + block.text : '') + '\n');
      const id = 'msg_' + Date.now();
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            id,
            type: 'message',
            role: 'assistant',
            model: j.model,
            content: [block],
            stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn',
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
      if (block.type === 'text') {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
      } else {
        ev('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} }
        });
        ev('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        });
      }
      ev('content_block_stop', { index: 0 });
      ev('message_delta', {
        delta: {
          stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn',
          stop_sequence: null
        },
        usage: { output_tokens: 5 }
      });
      ev('message_stop', {});
      res.end();
    });
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
