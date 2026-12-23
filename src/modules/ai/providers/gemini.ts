import { EMBEDDING_DIMS } from '../../../db/schema.js';
import { fetchWithRetry, httpError, LlmError, sseJson, type Embedder, type LlmEvent, type LlmProvider, type LlmRequest, type SpeechSynth } from '../llm.js';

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
    async synthesize(text, signal, language) {
      const res = await fetchWithRetry(`${BASE}/models/${encodeURIComponent(modelId)}:generateContent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              languageCode: language === 'ar' ? 'ar-EG' : 'en-US',
              voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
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
  };
}
