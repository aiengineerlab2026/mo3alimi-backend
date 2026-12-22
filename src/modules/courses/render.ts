import { renderPageAsImage } from 'unpdf';
import { AppError } from '../../shared/http/errors.js';

const RENDER_TIMEOUT_MS = 15_000;

/**
 * Renders one page of a stored (already validated) PDF to PNG, about 1300 px wide.
 * ponytail: rendered per request, in-process; cache the PNGs or move to a worker if previews get heavy.
 */
export async function unpdfRender(pdf: Buffer, page: number): Promise<Buffer> {
  const out = await Promise.race([
    renderPageAsImage(new Uint8Array(pdf), page, { canvasImport: () => import('@napi-rs/canvas'), width: 1300 }),
    new Promise<never>((_, reject) => {
      setTimeout(() => { reject(new AppError(422, 'RENDER_TIMEOUT', 'This page could not be shown')); }, RENDER_TIMEOUT_MS).unref();
    }),
  ]);
  return Buffer.from(out);
}
