import { describe, expect, it } from 'vitest';
import { wavInfo } from '../wav.js';
import { interactionAudio, ttsLanguageCode, voiceIdOf, wavFromPcm } from './gemini.js';

describe('gemini cloned voices', () => {
  it('reads the voice id from the shapes the SDKs use, and refuses anything that is not a voice id', () => {
    expect(voiceIdOf({ id: 'voice_abc123' })).toBe('voice_abc123');
    expect(voiceIdOf({ replicated_voice: { id: 'voice_x' } })).toBe('voice_x');
    expect(voiceIdOf({ name: 'voices/voice_y' })).toBe('voice_y');
    expect(voiceIdOf({ id: '../models/x' })).toBeNull();
    expect(voiceIdOf(null)).toBeNull();
  });

  it('takes the last audio part of the model output', () => {
    const body = { steps: [{ type: 'user_input', content: [{ type: 'audio', data: 'in' }] }, { type: 'model_output', content: [{ type: 'text', text: 'x' }, { type: 'audio', data: 'AAA' }, { type: 'audio', data: 'BBB' }] }] };
    expect(interactionAudio(body)).toBe('BBB');
    expect(interactionAudio({ output_audio: { data: 'SDK' } })).toBe('SDK');
    expect(interactionAudio({})).toBeNull();
  });

  it('parses WAV headers and rejects non-PCM or truncated files', () => {
    expect(wavInfo(wavFromPcm(Buffer.alloc(48000), 24000))).toMatchObject({ channels: 1, sampleRate: 24000, bitsPerSample: 16, seconds: 1 });
    const float = wavFromPcm(Buffer.alloc(48000), 24000);
    float.writeUInt16LE(3, 20);
    expect(wavInfo(float)).toBeNull();
    expect(wavInfo(Buffer.from('RIFF0000WAVE'))).toBeNull();
  });
});

describe('ttsLanguageCode', () => {
  it('keeps an accent of the same language and falls back otherwise', () => {
    expect(ttsLanguageCode('ar', 'ar-EG')).toBe('ar-EG');
    expect(ttsLanguageCode('ar', 'en-GB')).toBe('ar-XA');
    expect(ttsLanguageCode('en', '')).toBe('en-US');
  });
});
