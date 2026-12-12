/** Server-only OpenRouter transport. Google model names keep their existing identity. */
export interface Schema {
  type?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  required?: string[];
  [key: string]: unknown;
}
export interface Request {
  model: string;
  contents: { role: 'user' | 'model'; parts: { text: string }[] }[];
  config: {
    systemInstruction?: string;
    responseMimeType?: string;
    responseSchema?: unknown;
    maxOutputTokens?: number;
    temperature?: number;
    abortSignal?: AbortSignal;
  };
}
export const openRouterModel = (model: string): string =>
  model.includes('/') ? model : `google/${model}`;

export function requestBody(request: Request): Record<string, unknown> {
  const { config } = request;
  const messages: Record<string, unknown>[] = [];
  if (config.systemInstruction)
    messages.push({ role: 'system', content: config.systemInstruction });
  for (const turn of request.contents) {
    const text = turn.parts.map(part => part.text).join('');
    if (turn.role === 'model' || text)
      messages.push({
        role: turn.role === 'model' ? 'assistant' : 'user',
        content: text || null
      });
  }
  const schema = config.responseSchema;
  return {
    model: openRouterModel(request.model),
    messages,
    stream: false,
    ...(schema
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'response', schema, strict: false }
          }
        }
      : config.responseMimeType === 'application/json'
        ? { response_format: { type: 'json_object' } }
        : {}),
    ...(config.maxOutputTokens ? { max_tokens: config.maxOutputTokens } : {}),
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {})
  };
}

type WireResponse = {
  error?: { code?: number; message?: string };
  choices?: { message?: { content?: string } }[];
};
function providerError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}
function checkError(value: WireResponse): void {
  if (value.error)
    throw providerError(
      value.error.code || 502,
      value.error.message || 'OpenRouter request failed.'
    );
}
export function createOpenRouterClient(apiKey: string, fetcher: typeof fetch = fetch) {
  async function send(request: Request) {
    const response = await fetcher('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody(request)),
      signal: request.config.abortSignal
        ? AbortSignal.any([request.config.abortSignal, AbortSignal.timeout(120_000)])
        : AbortSignal.timeout(120_000)
    });
    if (!response.ok) {
      // Keep credentials and upstream response bodies out of automation logs.
      const body = (await response.json().catch(() => null)) as WireResponse | null;
      const context =
        response.status === 413 ||
        (response.status === 400 &&
          /token|context|too long|exceeds the maximum|input size/i.test(
            body?.error?.message ?? ''
          ));
      throw providerError(
        context ? 400 : response.status,
        `OpenRouter HTTP ${response.status}${context ? ' context limit' : ''}`
      );
    }
    return response;
  }
  return {
    models: {
      async generateContent(request: Request) {
        const raw = (await (await send(request)).json()) as WireResponse;
        checkError(raw);
        return { text: raw.choices?.[0]?.message?.content ?? '' };
      }
    }
  };
}
