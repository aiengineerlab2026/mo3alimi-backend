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
});
