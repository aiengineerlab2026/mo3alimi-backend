import { EMBEDDING_DIMS } from '../../../db/schema.js';
import { fetchWithRetry, httpError, LlmError, sseJson, type Embedder, type LlmEvent, type LlmProvider, type LlmRequest, type ImageGen, type SpeechSynth, VoiceRejectedError } from '../llm.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

interface GeminiChunk {
  candidates?: { content?: { parts?: { text?: string; functionCall?: { name: string; args?: unknown } }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

export function geminiProvider(apiKey: string, modelId: string): LlmProvider {
  const headers = { 'x-goog-api-key': apiKey, 'content-type': 'application/json' };
  return {
    key: 'gemini-flash',
    displayName: 'Gemini Flash 3.8',
    provider: 'gemini',
    modelId,
    status: () => (!apiKey ? 'missing_credentials' : !modelId ? 'missing_model' : 'ready'),

    async verify(signal) {
      const res = await fetch(`${BASE}/models/${encodeURIComponent(modelId)}`, { headers, ...(signal ? { signal } : {}) });
      await res.body?.cancel();
      if (!res.ok) throw httpError(res.status === 400 ? 401 : res.status); // Gemini returns 400 for a bad key
    },

    async *stream(req: LlmRequest): AsyncIterable<LlmEvent> {
      const body = {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: req.messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [...(m.images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data.toString('base64') } })), { text: m.content }],
        })),
        ...(req.tools?.length
          ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] }
          : {}),
        generationConfig: {
          maxOutputTokens: req.maxOutputTokens ?? 4096,
          ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
          // Thinking tokens count against maxOutputTokens; on long structured drafts they truncated the JSON.
          ...(req.jsonSchema ? { responseMimeType: 'application/json', responseJsonSchema: req.jsonSchema, thinkingConfig: { thinkingLevel: 'low' } } : {}),
        },
      };
      const res = await fetchWithRetry(`${BASE}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      let usage = { inputTokens: 0, outputTokens: 0 };
      let truncated = false;
      for await (const raw of sseJson(res.body)) {
        const chunk = raw as GeminiChunk;
        if (chunk.candidates?.[0]?.finishReason === 'MAX_TOKENS') truncated = true;
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          if (part.text) yield { type: 'text', text: part.text };
          if (part.functionCall) yield { type: 'tool_call', name: part.functionCall.name, args: part.functionCall.args ?? {} };
        }
        if (chunk.usageMetadata) {
          usage = {
            inputTokens: chunk.usageMetadata.promptTokenCount ?? 0,
            // Thinking tokens are billed as output: count them for quotas and cost.
            outputTokens: (chunk.usageMetadata.candidatesTokenCount ?? 0) + (chunk.usageMetadata.thoughtsTokenCount ?? 0),
          };
        }
      }
      yield { type: 'done', usage, truncated };
    },
  };
}

/** Gemini embeddings, truncated to the column's dimensions (cosine distance is scale-invariant). */
export function geminiEmbedder(apiKey: string, modelId: string): Embedder {
  const headers = { 'x-goog-api-key': apiKey, 'content-type': 'application/json' };
  return {
    key: 'gemini-embedding',
    modelId,
    status: () => (!apiKey ? 'missing_credentials' : !modelId ? 'missing_model' : 'ready'),
    async embed(texts, task, signal) {
      const res = await fetchWithRetry(`${BASE}/models/${encodeURIComponent(modelId)}:batchEmbedContents`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${modelId}`,
            content: { parts: [{ text }] },
            taskType: task === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
            outputDimensionality: EMBEDDING_DIMS,
          })),
        }),
        signal,
      });
      const body = (await res.json()) as { embeddings?: { values?: number[] }[] };
      const vectors = (body.embeddings ?? []).map((e) => e.values ?? []);
      if (vectors.length !== texts.length || vectors.some((v) => v.length !== EMBEDDING_DIMS)) throw new LlmError('AI_PROVIDER_ERROR');
      return vectors;
    },
  };
}

/** Gemini TTS locale. `ar-XA` is Modern Standard Arabic; `ar-EG` is Egyptian dialect and misreads فصحى. */
export function ttsLanguageCode(language: 'ar' | 'en' | undefined, accent?: string): string {
  const fallback = language === 'ar' ? 'ar-XA' : 'en-US';
  // The accent must be a locale of the same language (validated on save; re-checked here).
  return accent && accent.slice(0, 2) === fallback.slice(0, 2) ? accent : fallback;
}

/** RIFF/WAVE header for 16-bit mono PCM. */
export function wavFromPcm(pcm: Buffer, sampleRate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Gemini image model: one image per prompt (no text reply). Safety-blocked prompts come back without an image. */
export function geminiImage(apiKey: string, modelId: string): ImageGen {
  return {
    key: 'gemini-image',
    modelId,
    status: () => (!apiKey ? 'missing_credentials' : !modelId ? 'missing_model' : 'ready'),
    async generate(prompt, signal, aspectRatio) {
      const res = await fetchWithRetry(`${BASE}/models/${encodeURIComponent(modelId)}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE'], candidateCount: 1, ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}) } }),
        signal,
      });
      const body = (await res.json()) as {
        candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const data = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
      if (!data) throw new LlmError('AI_PROVIDER_ERROR'); // also: blocked by the provider's safety filters
      return { bytes: Buffer.from(data, 'base64'), usage: { inputTokens: body.usageMetadata?.promptTokenCount ?? 0, outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0 } };
    },
  };
}

/**
 * Gemini native TTS. Send the plain text only: this model reads any style instruction aloud and rejects
 * systemInstruction. It returns a WAV file (some versions return raw 16-bit PCM, which is wrapped).
 */
export function geminiSpeech(apiKey: string, modelId: string, voice: string): SpeechSynth {
  const headers = { 'x-goog-api-key': apiKey, 'content-type': 'application/json' };
  return {
    key: 'gemini-tts',
    modelId,
    voice,
    status: () => (!apiKey ? 'missing_credentials' : !modelId ? 'missing_model' : 'ready'),
    async synthesize(text, signal, language, chosen, accent) {
      if (chosen?.startsWith('voice_')) return synthesizeCloned(text, signal, chosen, language, accent);
      const res = await fetchWithRetry(`${BASE}/models/${encodeURIComponent(modelId)}:generateContent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              languageCode: ttsLanguageCode(language, accent),
              voiceConfig: { prebuiltVoiceConfig: { voiceName: chosen ?? voice } },
            },
          },
        }),
        signal,
      });
      const body = (await res.json()) as {
        candidates?: { content?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] } }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const inline = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
      if (!inline?.data) throw new LlmError('AI_PROVIDER_ERROR');
      const bytes = Buffer.from(inline.data, 'base64');
      const rate = Number(/rate=(\d+)/.exec(inline.mimeType ?? '')?.[1] ?? 24000);
      const wav = bytes.subarray(0, 4).toString() === 'RIFF' ? bytes : wavFromPcm(bytes, rate);
      return { wav, usage: { inputTokens: body.usageMetadata?.promptTokenCount ?? 0, outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0 } };
    },

    async createVoice(source, consent, signal) {
      // One attempt: a retried create could leave a duplicate voice behind in the project.
      const res = await fetch(`${BASE}/voices`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          store: true,
          voice: {
            model: modelId,
            type: 'replicated',
            display_name: 'Mo3alimi teacher voice', // no personal data in the provider record
            replicated: {
              source_audio: { mime_type: 'audio/wav', data: source.toString('base64') },
              consent_audio: { mime_type: 'audio/wav', data: consent.toString('base64') },
            },
          },
        }),
        signal,
      }).catch(() => {
        throw new LlmError(signal.aborted ? 'AI_TIMEOUT' : 'AI_PROVIDER_ERROR');
      });
      if (res.status === 400) {
        await res.body?.cancel();
        throw new VoiceRejectedError();
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw httpError(res.status);
      }
      const id = voiceIdOf(await res.json());
      if (!id) throw new LlmError('AI_PROVIDER_ERROR');
      return id;
    },

    async deleteVoice(voiceId, signal) {
      const res = await fetch(`${BASE}/voices/${encodeURIComponent(voiceId)}`, { method: 'DELETE', headers, signal });
      await res.body?.cancel();
      // Already gone (expired after a year unused) counts as deleted.
      if (!res.ok && res.status !== 404) throw httpError(res.status);
    },
  };

  /** Cloned voices are only documented on the Interactions API, not generateContent. */
  async function synthesizeCloned(text: string, signal: AbortSignal, voiceId: string, language?: 'ar' | 'en', accent?: string) {
    const res = await fetchWithRetry(`${BASE}/interactions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: modelId,
        input: [{ type: 'user_input', content: [{ type: 'text', text }] }],
        response_format: { type: 'audio' },
        // Interactions API spells it 'language' (it rejects language_code with a 400).
        generation_config: { speech_config: [{ voice: voiceId, language: ttsLanguageCode(language, accent) }] },
      }),
      signal,
    });
    const data = interactionAudio(await res.json());
    if (!data) throw new LlmError('AI_PROVIDER_ERROR');
    const bytes = Buffer.from(data, 'base64');
    return { wav: bytes.subarray(0, 4).toString() === 'RIFF' ? bytes : wavFromPcm(bytes, 24000), usage: { inputTokens: 0, outputTokens: 0 } };
  }
}

/** Provider voice ids look like `voice_…`; anything else is refused so it never reaches a URL path unchecked. */
const VOICE_ID = /^voice_[A-Za-z0-9_-]{1,200}$/;

/** The created voice's id. The REST wrapper isn't documented, so accept the shapes the SDKs read. */
export function voiceIdOf(body: unknown): string | null {
  const b = body as { id?: unknown; name?: unknown; voice?: { id?: unknown; name?: unknown }; replicated_voice?: { id?: unknown }; replicatedVoice?: { id?: unknown } } | null;
  const candidates = [b?.id, b?.replicated_voice?.id, b?.replicatedVoice?.id, b?.voice?.id, b?.name, b?.voice?.name];
  for (const c of candidates) {
    const id = typeof c === 'string' ? c.replace(/^voices\//, '') : '';
    if (VOICE_ID.test(id)) return id;
  }
  return null;
}

/** Last audio part of the model output: `output_audio.data`, or `steps[type=model_output].content[type=audio].data`. */
export function interactionAudio(body: unknown): string | null {
  const b = body as { output_audio?: { data?: unknown }; outputAudio?: { data?: unknown }; steps?: { type?: string; content?: { type?: string; data?: unknown }[] }[] } | null;
  const direct = b?.output_audio?.data ?? b?.outputAudio?.data;
  if (typeof direct === 'string' && direct) return direct;
  const steps = b?.steps ?? [];
  const parts = steps.filter((st) => st.type === 'model_output').flatMap((st) => st.content ?? []).filter((c) => c.type === 'audio' && typeof c.data === 'string');
  return (parts.at(-1)?.data as string | undefined) ?? null;
}
