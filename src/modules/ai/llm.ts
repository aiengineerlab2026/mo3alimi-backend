/** Provider-independent LLM contract. Providers never see API keys from anywhere but backend env. */
export const MODEL_KEYS = ['gemini-flash', 'gpt-sol'] as const;
export type ModelKey = (typeof MODEL_KEYS)[number];

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Untrusted images (already type-checked by magic bytes) sent with a user message. */
  images?: { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: Buffer }[];
}
export interface LlmTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}
export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  jsonSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}
export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}
export type LlmEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; args: unknown }
  | { type: 'done'; usage: LlmUsage; truncated?: boolean }; // truncated: stopped at maxOutputTokens

export type ProviderStatus = 'ready' | 'missing_credentials' | 'missing_model';

export type LlmErrorCode =
  | 'AI_NOT_CONFIGURED'
  | 'AI_AUTH_FAILED'
  | 'AI_MODEL_UNAVAILABLE'
  | 'AI_RATE_LIMITED'
  | 'AI_TIMEOUT'
  | 'AI_PROVIDER_ERROR';

export class LlmError extends Error {
  constructor(
    readonly code: LlmErrorCode,
    readonly retryable = false,
  ) {
    super(code);
    this.name = 'LlmError';
  }
}

export interface LlmProvider {
  readonly key: ModelKey;
  readonly displayName: string;
  readonly provider: 'gemini' | 'openai';
  readonly modelId: string;
  status(): ProviderStatus;
  /** Calls the provider's model metadata endpoint; throws LlmError when unusable. */
  verify(signal?: AbortSignal): Promise<void>;
  stream(req: LlmRequest): AsyncIterable<LlmEvent>;
}

/** Embedding model for RAG; configured separately from the chat model (GEMINI_EMBEDDING_MODEL). */
export interface Embedder {
  readonly key: string;
  readonly modelId: string;
  status(): ProviderStatus;
  embed(texts: string[], task: 'document' | 'query', signal: AbortSignal): Promise<number[][]>;
}

/** Text-to-speech model for narration (GEMINI_TTS_MODEL). Returns a complete WAV file. */
export interface SpeechSynth {
  readonly key: string;
  readonly modelId: string;
  readonly voice: string;
  status(): ProviderStatus;
  /** `voice` = a cloned voice id (`voice_…`) or a prebuilt voice name; omitted = the configured voice. */
  synthesize(text: string, signal: AbortSignal, language?: 'ar' | 'en', voice?: string, accent?: string): Promise<{ wav: Buffer; usage: LlmUsage }>;
  /** Clones a voice from a reference clip and a recited consent statement (both WAV). Returns the provider voice id. */
  createVoice(source: Buffer, consent: Buffer, signal: AbortSignal): Promise<string>;
  deleteVoice(voiceId: string, signal: AbortSignal): Promise<void>;
}

/** Image model for lesson illustrations (GEMINI_IMAGE_MODEL). Returns one image's bytes as the provider labels them. */
export interface ImageGen {
  readonly key: string;
  readonly modelId: string;
  status(): ProviderStatus;
  generate(prompt: string, signal: AbortSignal, aspectRatio?: '1:1' | '16:9'): Promise<{ bytes: Buffer; usage: LlmUsage }>;
}

/** The provider refused the recordings (e.g. consent not recited, different speakers, synthetic audio). */
export class VoiceRejectedError extends Error {
  constructor() {
    super('Voice recordings were rejected');
    this.name = 'VoiceRejectedError';
  }
}

/** Maps an HTTP status from a provider to a typed error. Provider bodies are never surfaced (they can echo input). */
export function httpError(status: number): LlmError {
  if (status === 401 || status === 403) return new LlmError('AI_AUTH_FAILED');
  if (status === 404) return new LlmError('AI_MODEL_UNAVAILABLE');
  if (status === 429) return new LlmError('AI_RATE_LIMITED', true);
  if (status >= 500) return new LlmError('AI_PROVIDER_ERROR', true);
  return new LlmError('AI_PROVIDER_ERROR');
}

/** fetch with bounded retries for transient failures (before any output is consumed). */
export async function fetchWithRetry(url: string, init: RequestInit, attempts = 3): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok) return res;
      const err = httpError(res.status);
      await res.body?.cancel();
      if (!err.retryable || i >= attempts - 1) throw err;
    } catch (e) {
      if (e instanceof LlmError) {
        if (!e.retryable || i >= attempts - 1) throw e;
      } else if (init.signal?.aborted) {
        throw new LlmError('AI_TIMEOUT');
      } else if (i >= attempts - 1) {
        throw new LlmError('AI_PROVIDER_ERROR');
      }
    }
    await new Promise((r) => setTimeout(r, 400 * 2 ** i));
  }
}

/** Parses a text/event-stream body into the JSON payloads of its `data:` lines. */
export async function* sseJson(body: ReadableStream<Uint8Array> | null): AsyncIterable<unknown> {
  if (!body) throw new LlmError('AI_PROVIDER_ERROR');
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      yield JSON.parse(data);
    }
  }
}
