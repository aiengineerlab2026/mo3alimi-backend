/** Header facts of a PCM WAV file, or null when it isn't one. Walks the RIFF chunks; never trusts the extension. */
export function wavInfo(buf: Buffer): { channels: number; sampleRate: number; bitsPerSample: number; seconds: number; data: Buffer } | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let fmt: { format: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null;
  for (let at = 12; at + 8 <= buf.length; ) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= buf.length) {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bitsPerSample: buf.readUInt16LE(body + 14) };
    } else if (id === 'data' && fmt) {
      if (fmt.format !== 1 || !fmt.channels || !fmt.sampleRate || !fmt.bitsPerSample) return null;
      const bytes = Math.min(size, buf.length - body);
      return { channels: fmt.channels, sampleRate: fmt.sampleRate, bitsPerSample: fmt.bitsPerSample, seconds: bytes / (fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8)), data: buf.subarray(body, body + bytes) };
    }
    at = body + size + (size % 2);
  }
  return null;
}
