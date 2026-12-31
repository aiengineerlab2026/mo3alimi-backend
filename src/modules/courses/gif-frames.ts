import { createCanvas } from '@napi-rs/canvas';
import { GifReader } from 'omggif';
import { AppError } from '../../shared/http/errors.js';

/** Decoding is synchronous CPU work on untrusted input: frame size and total pixels are capped first. */
const MAX_PIXELS = 2_000_000;
const MAX_TOTAL_PIXELS = 300_000_000;
const MAX_FRAMES = 600;
const SAMPLES = 8;

/**
 * Frames sampled evenly from a GIF (first and last included), composited as the browser shows them, as PNG with the
 * time each starts. Delays below 2/100 s play as 1/10 s in browsers, so timings follow that.
 * ponytail: disposal "restore previous" (3) is treated as "keep"; exact for the common GIFs, approximate for others.
 */
export function gifFrames(buf: Buffer, samples = SAMPLES) {
  let r: GifReader;
  try {
    r = new GifReader(new Uint8Array(buf));
  } catch {
    throw new AppError(422, 'UNREADABLE_FILE', 'This GIF could not be read');
  }
  const { width, height } = r;
  const n = r.numFrames();
  if (!n || width * height > MAX_PIXELS || n > MAX_FRAMES || width * height * n > MAX_TOTAL_PIXELS) throw new AppError(422, 'FILE_TOO_LARGE', 'This GIF is too large to read');
  const want = Math.min(samples, n);
  const pick = new Set(Array.from({ length: want }, (_, k) => (want === 1 ? 0 : Math.round((k * (n - 1)) / (want - 1)))));
  const rgba = new Uint8ClampedArray(width * height * 4);
  const frames: { at: number; png: Buffer }[] = [];
  let at = 0;
  try {
    for (let i = 0; i < n; i++) {
      const info = r.frameInfo(i);
      r.decodeAndBlitFrameRGBA(i, rgba);
      if (pick.has(i)) frames.push({ at, png: toPng(rgba, width, height) });
      at += (info.delay < 2 ? 10 : info.delay) * 10;
      if (info.disposal === 2) for (let y = info.y; y < Math.min(height, info.y + info.height); y++) rgba.fill(0, (y * width + info.x) * 4, (y * width + Math.min(width, info.x + info.width)) * 4);
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(422, 'UNREADABLE_FILE', 'This GIF could not be read');
  }
  return { frames, durationMs: at };
}

function toPng(rgba: Uint8ClampedArray, width: number, height: number) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(width, height);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
  return canvas.toBuffer('image/png');
}
