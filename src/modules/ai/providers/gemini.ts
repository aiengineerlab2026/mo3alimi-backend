import { fetchWithRetry, httpError, sseJson, type LlmEvent, type LlmProvider, type LlmRequest } from '../llm.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

interface GeminiChunk {
  candidates?: { content?: { parts?: { text?: string; functionCall?: { name: string; args?: unknown } }[] } }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

export function geminiProvider(apiKey: string, modelId: string): LlmProvider {
  const headers = { 'x-goog-api-key': apiKey, 'content-type': 'application/json' };
  return {
    key: 'gemini-flash',
    displayName: 'Gemini Flash 3.5',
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
        contents: req.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        ...(req.tools?.length
          ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] }
          : {}),
        generationConfig: {
          maxOutputTokens: req.maxOutputTokens ?? 4096,
          ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
          ...(req.jsonSchema ? { responseMimeType: 'application/json', responseJsonSchema: req.jsonSchema } : {}),
        },
      };
      const res = await fetchWithRetry(`${BASE}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      let usage = { inputTokens: 0, outputTokens: 0 };
      for await (const raw of sseJson(res.body)) {
        const chunk = raw as GeminiChunk;
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          if (part.text) yield { type: 'text', text: part.text };
          if (part.functionCall) yield { type: 'tool_call', name: part.functionCall.name, args: part.functionCall.args ?? {} };
        }
        if (chunk.usageMetadata) {
          usage = {
            inputTokens: chunk.usageMetadata.promptTokenCount ?? 0,
            outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
          };
        }
      }
      yield { type: 'done', usage };
    },
  };
}
