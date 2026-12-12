let buffer = Buffer.alloc(0);

/** The MCP stdio transport: one JSON-RPC message per line. */
export function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function parseMessages(chunk) {
  buffer = Buffer.concat([buffer, chunk]);
  const messages = [];
  while (true) {
    const newline = buffer.indexOf(0x0a);
    if (newline === -1) break;
    const line = buffer.subarray(0, newline).toString('utf8').trim();
    buffer = buffer.subarray(newline + 1);
    if (!line) continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      // A malformed line has no id to answer; skip it and keep the stream usable.
    }
  }
  return messages;
}

// Handle messages concurrently so a held hook does not delay other calls.
export function listen(handleMessage) {
  process.stdin.on('data', chunk => {
    for (const message of parseMessages(chunk)) void handleMessage(message);
  });
  process.stdin.resume();
}
