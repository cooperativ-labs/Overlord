const http = require('http'),
  fs = require('fs'),
  path = require('path');
const S = process.env.STATE;
const LOG = process.env.BLOG;
http
  .createServer((req, res) => {
    let b = '';
    req.on('data', d => (b += d));
    req.on('end', () => {
      const j = b ? JSON.parse(b) : {};
      const f = j.flags || {};
      const p = req.url.split('?')[0];
      let out = {};
      if (p === '/api/protocol/attach') {
        const id = f['--execution-request-id'] || 'X';
        out = {
          sessionKey: 'sess_' + id,
          session: { sessionKey: 'sess_' + id, id: 's-' + id },
          mission: { id: 'm1', displayId: 'coo:1' },
          objective: { id: 'o-' + id, displayId: 'coo:1.' + id.toLowerCase() },
          coordination: { executionRequestId: id }
        };
      } else if (p === '/api/protocol/hook-event' && f['--hook-type'] === 'Stop') {
        const k = f['--session-key'] || '';
        const done = fs.existsSync(path.join(S, 'delivered', k));
        out = {
          eventId: null,
          objectiveId: 'o',
          sessionId: 's',
          deliveryStatus: done
            ? { needed: false, reason: null }
            : { needed: true, reason: 'still executing' }
        };
      }
      fs.appendFileSync(LOG, JSON.stringify({ p, flags: f, out }) + '\n');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(out));
    });
  })
  .listen(+process.env.BPORT, '127.0.0.1');
