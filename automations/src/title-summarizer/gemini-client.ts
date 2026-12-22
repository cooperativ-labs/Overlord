import { createOpenRouterClient, type Schema } from '../openrouter/index.js';

import { readGeminiConfigFromEnv } from './config.js';

let cachedClient: ReturnType<typeof createOpenRouterClient> | null | undefined;

export function getGeminiClient(
  env: NodeJS.ProcessEnv = process.env
): ReturnType<typeof createOpenRouterClient> | null {
  if (cachedClient !== undefined) {
    return cachedClient;
  }

  const config = readGeminiConfigFromEnv(env);
  cachedClient = config ? createOpenRouterClient(config.apiKey) : null;
  return cachedClient;
}

export function resetGeminiClientForTests(): void {
  cachedClient = undefined;
}

export async function generateGeminiText(params: {
  prompt: string;
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  env?: NodeJS.ProcessEnv;
  logPrefix?: string;
  /** Requests JSON output matching this schema. */
  responseSchema?: Schema;
  signal?: AbortSignal;
  /** `return-null` (default) logs a failed provider call; `throw` passes it to the caller. */
  onError?: 'return-null' | 'throw';
}): Promise<string | null> {
  const {
    prompt,
    systemInstruction,
    temperature = 0.3,
    maxOutputTokens = 256,
    env = process.env,
    logPrefix = '[automations/title-summarizer/gemini]',
    responseSchema,
    signal,
    onError = 'return-null'
  } = params;

  const client = getGeminiClient(env);
  const config = readGeminiConfigFromEnv(env);
  if (!client || !config) {
    console.warn(`${logPrefix} OPENROUTER_API_KEY not set`);
    return null;
  }

  try {
    const response = await client.models.generateContent({
      model: config.model,
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }]
        }
      ],
      config: {
        ...(systemInstruction ? { systemInstruction } : {}),
        temperature,
        maxOutputTokens,
        ...(responseSchema ? { responseMimeType: 'application/json', responseSchema } : {}),
        ...(signal ? { abortSignal: signal } : {})
      }
    });

    const text = (response.text ?? '').trim();
    return text || null;
  } catch (error) {
    if (onError === 'throw') throw error;
    console.warn(`${logPrefix} Gemini call failed:`, error);
    return null;
  }
}
