import { afterEach, describe, expect, it, vi } from 'vitest';
import { openAiProvider } from './openai.js';

afterEach(() => vi.unstubAllGlobals());

describe('openAiProvider', () => {
  it('never sends temperature: GPT Sol rejects anything but the default', async () => {
    const fetch = vi.fn(async () => new Response('data: [DONE]\n\n', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    for await (const _ of openAiProvider('k', 'gpt-6.2-sol').stream({ system: 's', messages: [{ role: 'user', content: 'hi' }], temperature: 0.3 })) expect(_).toBeDefined();
    const body = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('temperature');
    expect(body.model).toBe('gpt-6.2-sol');
  });

  it('sends tool requests to the Responses API (GPT Sol rejects tools in Chat Completions) and reads text, calls and usage', async () => {
    const events = [
      { type: 'response.output_text.delta', delta: 'Sure' },
      { type: 'response.output_item.done', item: { type: 'function_call', name: 'create_course', arguments: '{"title":"Fractions"}' } },
      { type: 'response.output_item.done', item: { type: 'function_call', name: 'create_lesson', arguments: '{bad' } },
      { type: 'response.incomplete', response: { usage: { input_tokens: 7, output_tokens: 3 }, incomplete_details: { reason: 'max_output_tokens' } } },
    ];
    const fetch = vi.fn(async () => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const out = [];
    for await (const ev of openAiProvider('k', 'gpt-6.2-sol').stream({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'create_course', description: 'd', parameters: { type: 'object' } }] })) out.push(ev);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/responses');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ instructions: 's', tools: [{ type: 'function', name: 'create_course' }], store: false });
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(out).toEqual([
      { type: 'text', text: 'Sure' },
      { type: 'tool_call', name: 'create_course', args: { title: 'Fractions' } },
      { type: 'tool_call', name: 'create_lesson', args: { __invalid: true } },
      { type: 'done', usage: { inputTokens: 7, outputTokens: 3 }, truncated: true },
    ]);
  });

  it('fails a Responses stream that reports an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`data: ${JSON.stringify({ type: 'response.failed' })}\n\n`, { status: 200 })));
    const run = async () => {
      for await (const _ of openAiProvider('k', 'm').stream({ system: 's', messages: [], tools: [{ name: 't', description: 'd', parameters: {} }] })) expect(_).toBeDefined();
    };
    await expect(run()).rejects.toMatchObject({ code: 'AI_PROVIDER_ERROR' });
  });
});
