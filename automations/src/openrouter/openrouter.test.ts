import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readGeminiConfigFromEnv } from '../title-summarizer/config.js';

import { createOpenRouterClient, type Request, requestBody } from './index.js';

const request: Request = {
  model: 'gemini-3.8-flash',
  contents: [{ role: 'user', parts: [{ text: 'Synthetic question' }] }],
  config: {
    systemInstruction: 'Synthetic system'
  }
};
function scriptedFetch(response: Response, inspect?: (init: RequestInit) => void): typeof fetch {
  return (async (url, init) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer synthetic-key');
    inspect?.(init!);
    return response;
  }) as typeof fetch;
}
test('credentials use OpenRouter only and preserve Google model defaults', () => {
  assert.equal(readGeminiConfigFromEnv({ GEMINI_API_KEY: 'old-key' }), null);
  assert.deepEqual(readGeminiConfigFromEnv({ OPENROUTER_API_KEY: ' synthetic-key ' }), {
    apiKey: 'synthetic-key',
    model: 'gemini-3.5-flash-lite'
  });
  assert.equal(requestBody(request).model, 'google/gemini-3.8-flash');
});

test('maps prompts and structured response schemas', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'string' } } };
  const client = createOpenRouterClient(
    'synthetic-key',
    scriptedFetch(
      Response.json({
        choices: [{ message: { content: '{"answer":"ok"}' }, finish_reason: 'stop' }]
      }),
      init => {
        const body = JSON.parse(String(init.body));
        assert.equal(body.model, 'google/gemini-3.8-flash');
        assert.deepEqual(body.messages, [
          { role: 'system', content: 'Synthetic system' },
          { role: 'user', content: 'Synthetic question' }
        ]);
        assert.equal(body.stream, false);
        assert.deepEqual(body.response_format.json_schema.schema, schema);
        assert.ok(init.signal);
      }
    )
  );
  const result = await client.models.generateContent({
    ...request,
    config: {
      ...request.config,
      responseSchema: schema
    }
  });
  assert.equal(result.text, '{"answer":"ok"}');
});

test('preserves status and classifies context errors without echoing upstream content', async () => {
  for (const status of [400, 401, 429, 503]) {
    const client = createOpenRouterClient(
      'synthetic-key',
      scriptedFetch(
        Response.json({ error: { message: 'private input exceeds context tokens' } }, { status })
      )
    );
    await assert.rejects(
      client.models.generateContent(request),
      (error: Error & { status?: number }) => {
        assert.equal(error.status, status);
        assert.doesNotMatch(error.message, /private input/);
        if (status === 400) assert.match(error.message, /context/);
        return true;
      }
    );
  }
});

test('forwards cancellation to the upstream fetch', async () => {
  const abort = new AbortController();
  abort.abort();
  const client = createOpenRouterClient('synthetic-key', (async (_url, init) => {
    assert.equal(init?.signal?.aborted, true);
    throw init?.signal?.reason;
  }) as typeof fetch);
  await assert.rejects(
    client.models.generateContent({ ...request, config: { abortSignal: abort.signal } })
  );
});
