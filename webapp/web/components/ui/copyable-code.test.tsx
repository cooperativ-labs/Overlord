import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { CopyableCode } from './copyable-code.tsx';

test('bare row renders code and a Copy button without a wrapper', () => {
  const html = renderToStaticMarkup(<CopyableCode value="ovld runner start" />);
  assert.match(html, /^<div class="flex items-center gap-2"><code class="[^"]*truncate/);
  assert.match(html, /ovld runner start/);
  assert.match(html, />Copy</);
});

test('label above the row with a background code box (CopyField)', () => {
  const html = renderToStaticMarkup(
    <CopyableCode label="Webhook URL" value="https://x" surface="background" />
  );
  assert.match(
    html,
    /^<div class="space-y-1"><p class="text-xs text-muted-foreground">Webhook URL<\/p>/
  );
  assert.match(html, /bg-background/);
});

test('comfortable, wrapping code with a description below (CopyCliCommand)', () => {
  const html = renderToStaticMarkup(
    <CopyableCode value="ovld login" description="Run once" size="comfortable" truncate={false} />
  );
  assert.match(html, /rounded-md border bg-muted\/60 px-3 py-2/);
  assert.doesNotMatch(html, /truncate/);
  assert.match(html, /Run once<\/p><\/div>$/);
});

test('header label shares a row with a disableable button (McpPage)', () => {
  const html = renderToStaticMarkup(
    <CopyableCode label="Server URL" labelPosition="header" size="comfortable" value="u" disabled />
  );
  assert.match(html, /justify-between[^>]*><p class="text-sm font-medium">Server URL<\/p><button/);
  assert.match(html, /h-7 shrink-0 gap-1\.5 px-2 text-xs/);
  assert.match(html, /disabled=""/);
});
