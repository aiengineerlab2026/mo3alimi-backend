// ponytail: mirrors frontend/src/features/courses/lesson-text.ts + narration.ts (speechChunks, sentenceGroups) and
// lesson-sync.ts (splitAtCues), so pre-generated clips are exactly the ones the player requests. Keep both in step;
// a drift only costs an on-demand synthesis, never wrong audio.

type SpeechChunk = { text: string; start: number };

/**
 * Turns lesson Markdown into clear plain text that is both shown and spoken, so the words on
 * screen are exactly the words being read (character offsets line up with speech boundaries).
 */
export function speakable(md: string) {
  return cleanArabic(md)
    .replace(/[\u2500-\u25FF\u{1F532}-\u{1F53D}\u{1F780}-\u{1F7FF}\u2023]/gu, '')
    .replace(/```\w*\n?/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*+•][ \t]+/gm, '')
    .replace(/^[ \t]*\|?([ \t]*:?-{3,}:?[ \t]*\|?)+[ \t]*$/gm, '') // table separator rows
    .replace(/[ \t]*\|[ \t]*/g, ' ')
    .replace(/\*\*|__|~~|`|(?<![\p{L}\p{N}])[*_]|[*_](?![\p{L}\p{N}])/gu, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** TTS script for the on-screen Markdown so karaoke follows the same words, not a rewritten narration. */
export function spokenFromShown(...chunks: Array<string | null | undefined>) {
  return speakable(chunks.filter((c): c is string => Boolean(c?.trim())).join('\n\n'));
}

/**
 * Characters that make Arabic voices misread words: tatweel (ـ), Persian/Urdu letter forms (ی ک ۀ),
 * invisible joiners and direction marks inside words, and emoji.
 */
export function cleanArabic(text: string) {
  return text
    .replace(/\u0640/g, '')
    .replace(/\u06CC/g, 'ي')
    .replace(/\u06A9/g, 'ك')
    .replace(/\u06C0/g, 'ة')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '')
    .replace(/\p{Extended_Pictographic}\uFE0F?/gu, '');
}

/** Words and the whitespace between them, with start offsets. */
export function tokenize(text: string) {
  const out: { text: string; start: number; space: boolean }[] = [];
  let i = 0;
  for (const piece of text.split(/(\s+)/)) {
    if (piece) out.push({ text: piece, start: i, space: /^\s+$/.test(piece) });
    i += piece.length;
  }
  return out;
}

/* ───── Arabic speech normalisation: what the voice says, not what is shown ───── */

const ONES = ['صفر', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
const TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مئة', 'مئتان', 'ثلاثمئة', 'أربعمئة', 'خمسمئة', 'ستمئة', 'سبعمئة', 'ثمانمئة', 'تسعمئة'];
// [one, two, 3–10 plural, 11+ singular]
const SCALES: [number, string, string, string, string][] = [
  [1e9, 'مليار', 'ملياران', 'مليارات', 'مليار'],
  [1e6, 'مليون', 'مليونان', 'ملايين', 'مليون'],
  [1e3, 'ألف', 'ألفان', 'آلاف', 'ألف'],
];

function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const rest = r < 20 ? ONES[r] : r % 10 ? `${ONES[r % 10]} و${TENS[Math.floor(r / 10)]}` : TENS[Math.floor(r / 10)];
  if (!h) return rest ?? '';
  return r ? `${HUNDREDS[h]} و${rest}` : (HUNDREDS[h] ?? '');
}

/**
 * Standalone cardinal in Modern Standard Arabic (masculine, nominative), e.g. 1687 → "ألف وستمئة وسبعة وثمانون".
 * ponytail: no gender agreement with the counted noun; numbers past 999 billion are read digit by digit.
 */
export function arabicNumber(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n >= 1e12) return String(n).split('').map((d) => ONES[Number(d)] ?? d).join(' ');
  if (n < 1000) return n === 0 ? 'صفر' : below1000(n);
  const words: string[] = [];
  let rest = n;
  for (const [size, one, two, few, many] of SCALES) {
    const k = Math.floor(rest / size);
    rest %= size;
    if (!k) continue;
    words.push(k === 1 ? one : k === 2 ? two : k <= 10 ? `${below1000(k)} ${few}` : `${below1000(k)} ${many}`);
  }
  if (rest) words.push(below1000(rest));
  return words.join(' و');
}

const LETTERS: Record<string, string> = {
  A: 'إيه', B: 'بي', C: 'سي', D: 'دي', E: 'إي', F: 'إف', G: 'جي', H: 'إتش', I: 'آي', J: 'جيه', K: 'كيه', L: 'إل', M: 'إم',
  N: 'إن', O: 'أو', P: 'بي', Q: 'كيو', R: 'آر', S: 'إس', T: 'تي', U: 'يو', V: 'في', W: 'دبليو', X: 'إكس', Y: 'واي', Z: 'زد',
};
const SYMBOLS: Record<string, string> = { '=': 'يساوي', '+': 'زائد', '×': 'ضرب', '÷': 'قسمة', '%': 'بالمئة', '٪': 'بالمئة' };
const toWestern = (s: string) => s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
const NUMBER = /\d+(?:,\d{3})*(?:[.٫]\d+)?[%٪]?/g;

function sayNumber(raw: string): string {
  const percent = /[%٪]$/.test(raw);
  const [int = '0', frac] = raw.replace(/[%٪]$/, '').replace(/,/g, '').split(/[.٫]/);
  let out = arabicNumber(Number(int));
  if (frac) {
    const zeros = /^0*/.exec(frac)?.[0].length ?? 0;
    out += ` فاصلة ${[...Array<string>(zeros).fill('صفر'), ...(frac.length > zeros ? [arabicNumber(Number(frac.slice(zeros)))] : [])].join(' ')}`;
  }
  return percent ? `${out} بالمئة` : out;
}

/** One word as an Arabic voice should say it: digits as words, Latin acronyms letter by letter, maths symbols. */
export function sayArabicWord(word: string): string {
  if (SYMBOLS[word]) return SYMBOLS[word];
  return toWestern(word)
    .replace(NUMBER, sayNumber)
    .replace(/\b[A-Z]{2,5}\b/g, (m) => m.split('').map((c) => LETTERS[c] ?? c).join(' '))
    .trim();
}

/**
 * The text to send to a voice, plus a map from spoken offsets back to the shown text, so karaoke highlighting
 * stays on the shown words. English is spoken as shown.
 */
export function speechText(text: string, lang: 'ar' | 'en'): { spoken: string; toShown: (i: number) => number } {
  if (lang !== 'ar') return { spoken: text, toShown: (i) => i };
  const starts: [number, number][] = [];
  let spoken = '';
  for (const t of tokenize(text)) {
    starts.push([spoken.length, t.start]);
    spoken += t.space ? t.text : sayArabicWord(t.text) || t.text;
  }
  return {
    spoken,
    toShown: (i) => {
      let found = 0;
      for (const [s, o] of starts) {
        if (s > i) break;
        found = o;
      }
      return found;
    },
  };
}

/** Short utterances stay intelligible; `start` is the offset in the original string so word events stay aligned. */
export function speechChunks(text: string, max = 240): SpeechChunk[] {
  const out: SpeechChunk[] = [];
  const pushRange = (from: number, to: number) => {
    let i = from;
    while (to - i > max) {
      let cut = text.lastIndexOf(' ', i + max);
      if (cut <= i + 40) cut = i + max;
      out.push({ text: text.slice(i, cut), start: i });
      i = cut;
      while (i < to && /\s/.test(text[i] ?? '')) i += 1;
    }
    if (i < to && text.slice(i, to).trim()) out.push({ text: text.slice(i, to), start: i });
  };
  if (!text.trim()) return out;
  // Sentence ends only. Arabic ، is a clause pause: splitting there drops iʿrāb context for TTS.
  const re = /(?<=[.!?؟。\n])\s+/g;
  let from = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index;
    if (at > from) pushRange(from, at);
    from = at + m[0].length;
  }
  if (from < text.length) pushRange(from, text.length);
  if (!out.length) {
    const start = text.search(/\S/);
    if (start >= 0) out.push({ text: text.slice(start), start });
  }
  return out;
}

/** Whole sentences packed into chunks of up to `max` characters, so each request keeps its sentence context. */
export function sentenceGroups(text: string, max: number): SpeechChunk[] {
  const out: SpeechChunk[] = [];
  for (const c of speechChunks(text, max)) {
    const last = out.at(-1);
    const end = c.start + c.text.length;
    if (last && end - last.start <= max) last.text = text.slice(last.start, end);
    else out.push({ ...c });
  }
  return out;
}

/** The part's opening message, as the tutor posts it. */
export const partMessage = (p: { content: string; question?: string | null }) => [p.content.trim(), p.question ? `**${p.question.trim()}**` : ''].filter(Boolean).join('\n\n');

/** The message text cut at its diagram cues (client: splitAtCues). */
function splitAtCues(text: string, cues: readonly { at: number }[]) {
  const at = cues.filter((c) => c.at > 0 && c.at < text.length).sort((a, b) => a.at - b.at);
  const out: string[] = [];
  let start = 0;
  for (const c of at) {
    if (c.at > start) out.push(text.slice(start, c.at));
    start = c.at;
  }
  out.push(text.slice(start));
  return out.filter((s) => s.trim());
}

/** Clip texts the player requests for a part's opening message (each WAV is one of these strings). */
export function partClips(
  p: { title: string; content: string; question?: string | null; visuals: readonly unknown[]; diagramFocus?: { cues: readonly { at: number }[] } | null },
  lang: 'ar' | 'en',
): string[] {
  const text = partMessage(p);
  // A message with the learner's name is spoken per learner: synthesised on demand.
  if (text.includes('{{')) return [];
  const spoken = splitAtCues(text, p.diagramFocus?.cues ?? []).map((s) => spokenFromShown(s));
  // With a chart and an image/page, the player reads the title first while the chart is on screen.
  if (p.diagramFocus && p.visuals.length && p.title.trim()) spoken.unshift(spokenFromShown(p.title));
  return [...new Set(spoken.filter((s) => s.trim()).flatMap((s) => sentenceGroups(s, 450).map((c) => speechText(c.text, lang).spoken)))];
}
