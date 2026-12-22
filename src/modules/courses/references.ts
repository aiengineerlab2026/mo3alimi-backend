import { strFromU8, unzipSync } from 'fflate';
import { extractText, getDocumentProxy } from 'unpdf';
import { AppError } from '../../shared/http/errors.js';

/**
 * Reference-document ingestion: type detection by magic bytes, text extraction per unit
 * (PDF page, PPTX slide, DOCX heading section, TXT section), chunking and injection flagging.
 * Everything here treats the file as hostile: bounded sizes, no macros, no embedded objects
 * are ever opened, and extracted text is only ever used as delimited data in prompts.
 */

export const DOC_KINDS = ['pdf', 'docx', 'pptx', 'txt'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_DOCUMENTS_PER_COURSE = 30;
const MAX_UNZIPPED_BYTES = 120 * 1024 * 1024; // zip-bomb ceiling (declared sizes)
const MAX_UNITS = 1000;
const MAX_TOTAL_CHARS = 3_000_000;
const SECTION_CHARS = 3000; // grouping size when a DOCX/TXT has no headings
const LABEL_CHARS = 80;

const invalid = (code: string, message: string) => new AppError(422, code, message);

/** Decides the type from the bytes; the extension must agree. TXT must be valid UTF-8 without NULs. */
export function detectKind(buf: Buffer, fileName: string): DocKind {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  const isPdf = buf.subarray(0, 5).toString('latin1') === '%PDF-';
  const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  if (isPdf && ext === 'pdf') return 'pdf';
  if (isZip && (ext === 'docx' || ext === 'pptx')) return ext; // the OOXML main part is verified on extraction
  if (!isPdf && !isZip && ext === 'txt') {
    if (buf.includes(0)) throw invalid('UNSUPPORTED_FILE', 'This text file is not plain UTF-8 text');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      throw invalid('UNSUPPORTED_FILE', 'This text file is not plain UTF-8 text');
    }
    return 'txt';
  }
  throw invalid('UNSUPPORTED_FILE', 'Only PDF, DOCX, PPTX and TXT files are supported, and the file content must match its extension');
}

export interface Extracted {
  units: string[];
  labels: string[] | null; // DOCX/TXT section titles; PDF/PPTX use numbers
  flagged: boolean;
}

export async function extractUnits(kind: DocKind, buf: Buffer): Promise<Extracted> {
  let units: string[];
  let labels: string[] | null = null;
  if (kind === 'pdf') units = await pdfPages(buf);
  else if (kind === 'pptx') units = pptxSlides(buf);
  else {
    const sections = kind === 'docx' ? docxSections(buf) : txtSections(buf);
    units = sections.map((s) => s.text);
    labels = sections.map((s) => s.label);
  }
  units = units.map((u) => u.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim());
  if (!units.some(Boolean)) throw invalid('NO_TEXT', 'No readable text was found (scanned documents are not supported yet)');
  if (units.length > MAX_UNITS) throw invalid('FILE_TOO_LARGE', `Documents are limited to ${MAX_UNITS} pages, slides or sections`);
  if (units.reduce((n, u) => n + u.length, 0) > MAX_TOTAL_CHARS) throw invalid('FILE_TOO_LARGE', 'This document has too much text');
  return { units, labels, flagged: units.some(looksLikeInjection) };
}

/* ───── PDF ───── */

async function pdfPages(buf: Buffer) {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    if (pdf.numPages > MAX_UNITS) throw invalid('FILE_TOO_LARGE', `Documents are limited to ${MAX_UNITS} pages`);
    const { text } = await extractText(pdf, { mergePages: false });
    return text;
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw invalid('UNREADABLE_FILE', 'This PDF could not be read (it may be damaged or password-protected)');
  }
}

/* ───── OOXML (DOCX / PPTX) ───── */

function openOoxml(buf: Buffer, mainType: string, want: (name: string) => boolean) {
  let total = 0;
  const names: string[] = [];
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buf), {
      filter: (f) => {
        total += f.originalSize;
        if (total > MAX_UNZIPPED_BYTES) throw invalid('FILE_TOO_LARGE', 'This document is too large');
        names.push(f.name);
        return f.name === '[Content_Types].xml' || want(f.name);
      },
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw invalid('UNREADABLE_FILE', 'This document could not be read');
  }
  const types = files['[Content_Types].xml'] ? strFromU8(files['[Content_Types].xml']) : '';
  if (names.some((n) => /vbaProject\.bin$/i.test(n)) || /macroEnabled/i.test(types)) throw invalid('MACROS_NOT_ALLOWED', 'Documents with macros are not allowed');
  if (!types.includes(mainType)) throw invalid('UNSUPPORTED_FILE', 'The file content does not match its extension');
  return files;
}

const decodeXml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeChar(Number(d)))
    .replace(/&amp;/g, '&');
const safeChar = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

function docxSections(buf: Buffer) {
  const files = openOoxml(buf, 'wordprocessingml.document.main+xml', (n) => n === 'word/document.xml');
  const xml = files['word/document.xml'] ? strFromU8(files['word/document.xml']) : '';
  const blocks = (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) ?? []).map((p) => {
    const text = decodeXml((p.match(/<w:t(?: [^>]*)?>[^<]*<\/w:t>|<w:tab\/>/g) ?? []).map((t) => (t === '<w:tab/>' ? ' ' : t.replace(/<[^>]+>/g, ''))).join(''));
    const style = /<w:pStyle w:val="([^"]*)"/.exec(p)?.[1] ?? '';
    return { text, heading: /<w:outlineLvl /.test(p) || /heading|title|^\d$/i.test(style) };
  });
  return toSections(blocks);
}

function pptxSlides(buf: Buffer) {
  const files = openOoxml(buf, 'presentationml.presentation.main+xml', (n) => n === 'ppt/presentation.xml' || n === 'ppt/_rels/presentation.xml.rels' || /^ppt\/slides\/slide\d+\.xml$/.test(n));
  const pres = files['ppt/presentation.xml'] ? strFromU8(files['ppt/presentation.xml']) : '';
  const rels = files['ppt/_rels/presentation.xml.rels'] ? strFromU8(files['ppt/_rels/presentation.xml.rels']) : '';
  const targets = new Map((rels.match(/<Relationship [^>]*>/g) ?? []).map((r) => [attr(r, 'Id'), attr(r, 'Target')]));
  // Presentation order comes from sldIdLst, not file names.
  const order = (pres.match(/<p:sldId [^>]*>/g) ?? []).map((t) => targets.get(attr(t, 'r:id'))).filter((t): t is string => !!t);
  return order.map((target) => {
    const file = files[`ppt/${target.replace(/^\/?ppt\//, '').replace(/^\.\.\//, '')}`];
    const xml = file ? strFromU8(file) : '';
    return (xml.match(/<a:p>[\s\S]*?<\/a:p>|<a:p [\s\S]*?<\/a:p>/g) ?? [])
      .map((p) => decodeXml((p.match(/<a:t>[^<]*<\/a:t>/g) ?? []).map((t) => t.slice(5, -6)).join('')))
      .filter(Boolean)
      .join('\n');
  });
}

/* ───── TXT ───── */

function txtSections(buf: Buffer) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = text.split(/\n\s*\n/).map((b) => ({ text: b.trim(), heading: /^#{1,6}\s/.test(b.trim()) }));
  return toSections(blocks.map((b) => ({ ...b, text: b.heading ? b.text.replace(/^#{1,6}\s+/, '') : b.text })));
}

/** Splits at headings when there are any; otherwise groups paragraphs into ~SECTION_CHARS sections. */
function toSections(blocks: { text: string; heading: boolean }[]) {
  const out: { label: string; text: string }[] = [];
  const hasHeadings = blocks.some((b) => b.heading && b.text);
  for (const b of blocks) {
    if (!b.text) continue;
    const last = out.at(-1);
    const startNew = !last || (hasHeadings ? b.heading : last.text.length + b.text.length > SECTION_CHARS);
    if (startNew) out.push({ label: b.text.split('\n')[0]?.slice(0, LABEL_CHARS) ?? '', text: b.text });
    else last.text += `\n\n${b.text}`;
  }
  return out;
}

/* ───── chunking & flagging ───── */

/** Splits a unit into overlapping chunks at whitespace. */
export function chunkText(text: string, size = 1200, overlap = 150): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const ws = text.lastIndexOf(' ', end);
      const nl = text.lastIndexOf('\n', end);
      const cut = Math.max(ws, nl);
      if (cut > start + size / 2) end = cut;
    }
    const piece = text.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return out;
}

const INJECTION =
  /ignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts|rules)|disregard (the |all )?(system|previous|above)|(reveal|print|show) (the |your )?system prompt|you are now (an?|the) |تجاهل (جميع |كل )?(التعليمات|الأوامر)|[\u200B\u2060\u202E]/i;

/** Defence in depth only: flags documents for teacher attention, never blocks or trusts them. */
export const looksLikeInjection = (text: string) => INJECTION.test(text);
