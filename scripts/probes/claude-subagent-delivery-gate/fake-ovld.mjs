#!/usr/bin/env node
// Stand-in for `ovld protocol attach|deliver` in the probe: records delivery in GATE_STATE.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [, , , sub, ...rest] = process.argv; // fake-ovld.mjs protocol <sub> ...
const id = rest[rest.indexOf('--execution-request-id') + 1];
if (sub === 'attach') console.log(JSON.stringify({ sessionKey: `sess_probe_${id}` }));
else if (sub === 'deliver') {
  mkdirSync(path.join(process.env.GATE_STATE, 'delivered'), { recursive: true });
  writeFileSync(path.join(process.env.GATE_STATE, 'delivered', id), 'yes');
  console.log(JSON.stringify({ delivered: id }));
} else console.log('{}');
