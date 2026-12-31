import { fetchWithRetry, httpError, sseJson, type LlmEvent, type LlmProvider, type LlmRequest } from '../llm.js';

const BASE = 'https://api.openai.com/v1';

interface OpenAiChunk {
  choices?: { delta?: { content?: string; tool_calls?: { index: number; function?: { name?: string; arguments?: string } }[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

export function openAiProvider(apiKey: string, modelId: string): LlmProvider {
  const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
  return {
    key: 'gpt-sol',
    displayName: 'GPT Sol',
    provider: 'openai',
    modelId,
    status: () => (!apiKey ? 'missing_credentials' : !modelId ? 'missing_model' : 'ready'),

    async verify(signal) {
      const res = await fetch(`${BASE}/models/${encodeURIComponent(modelId)}`, { headers, ...(signal ? { signal } : {}) });
      await res.body?.cancel();
      if (!res.ok) throw httpError(res.status);
    },

    async *stream(req: LlmRequest): AsyncIterable<LlmEvent> {
      const body = {
        model: modelId,
        stream: true,
        stream_options: { include_usage: true },
        max_completion_tokens: req.maxOutputTokens ?? 4096,
        // ponytail: no temperature; GPT Sol (reasoning) rejects all but the default 1. Send it per model if a non-reasoning model is configured.
        messages: [
          { role: 'system', content: req.system },
          ...req.messages.map((m) =>
            m.images?.length
              ? { role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mimeType};base64,${i.data.toString('base64')}` } }))] }
              : { role: m.role, content: m.content },
          ),
        ],
        ...(req.tools?.length
          ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) }
          : {}),
        ...(req.jsonSchema
          ? { response_format: { type: 'json_schema', json_schema: { name: 'output', schema: req.jsonSchema } } }
          : {}),
      };
      const res = await fetchWithRetry(`${BASE}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      const calls = new Map<number, { name: string; args: string }>();
      let usage = { inputTokens: 0, outputTokens: 0 };
      for await (const raw of sseJson(res.body)) {
        const chunk = raw as OpenAiChunk;
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.content) yield { type: 'text', text: delta.content };
        for (const tc of delta?.tool_calls ?? []) {
          const cur = calls.get(tc.index) ?? { name: '', args: '' };
          cur.name += tc.function?.name ?? '';
          cur.args += tc.function?.arguments ?? '';
          calls.set(tc.index, cur);
        }
        if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 };
      }
      for (const c of calls.values()) {
        let args: unknown;
        try {
          args = JSON.parse(c.args || '{}');
        } catch {
          args = { __invalid: true };
        }
        yield { type: 'tool_call', name: c.name, args };
      }
      yield { type: 'done', usage };
    },
  };
}
