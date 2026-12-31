import { strToU8, zipSync } from 'fflate';
import { GifWriter } from 'omggif';

/** Minimal valid PDF with one text line per page (ASCII only). */
export function makePdf(pages: string[]) {
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Kids[${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}]/Count ${pages.length}>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  pages.forEach((t, i) => {
    const stream = `BT /F1 12 Tf 20 200 Td (${t.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    objs.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`);
    objs.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const types = (main: string) =>
  `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/main.xml" ContentType="application/vnd.${main}"/></Types>`;

export function makeDocx(paras: { text: string; heading?: boolean }[], opts: { macro?: boolean } = {}) {
  const body = paras.map((p) => `<w:p>${p.heading ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : ''}<w:r><w:t xml:space="preserve">${esc(p.text)}</w:t></w:r></w:p>`).join('');
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(types(opts.macro ? 'ms-word.document.macroEnabled.main+xml' : 'openxmlformats-officedocument.wordprocessingml.document.main+xml')),
    'word/document.xml': strToU8(`<w:document><w:body>${body}</w:body></w:document>`),
  };
  if (opts.macro) files['word/vbaProject.bin'] = new Uint8Array([1, 2, 3]);
  return Buffer.from(zipSync(files));
}

/** Slides in display order; file names are deliberately reversed so order must come from sldIdLst. */
/** A tiny animated GIF: `frames` 4×4 frames, 0.5 s each, a different colour each. */
export function makeGif(frames: number) {
  const buf = Buffer.alloc(4096);
  const w = new GifWriter(buf, 4, 4, { palette: [0x000000, 0xff0000, 0x00ff00, 0x0000ff], loop: 0 });
  for (let i = 0; i < frames; i++) w.addFrame(0, 0, 4, 4, new Array<number>(16).fill(i % 4), { delay: 50 });
  return Buffer.from(buf.subarray(0, w.end()));
}

/** `images[i]`: picture bytes placed on slide i (embedded media, as PowerPoint stores them). */
export function makePptx(slides: string[], images: Buffer[][] = []) {
  const n = slides.length;
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(types('openxmlformats-officedocument.presentationml.presentation.main+xml')),
    'ppt/presentation.xml': strToU8(`<p:presentation><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(`<Relationships>${slides.map((_, i) => `<Relationship Id="rId${i + 1}" Type="slide" Target="slides/slide${n - i}.xml"/>`).join('')}</Relationships>`),
  };
  slides.forEach((t, i) => {
    files[`ppt/slides/slide${n - i}.xml`] = strToU8(`<p:sld><a:p><a:r><a:t>${esc(t)}</a:t></a:r></a:p></p:sld>`);
  });
  images.forEach((imgs, i) => {
    files[`ppt/slides/_rels/slide${n - i}.xml.rels`] = strToU8(`<Relationships>${imgs.map((_, j) => `<Relationship Id="rIm${j}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/s${i}i${j}.png"/>`).join('')}</Relationships>`);
    imgs.forEach((b, j) => (files[`ppt/media/s${i}i${j}.png`] = new Uint8Array(b)));
  });
  return Buffer.from(zipSync(files));
}
