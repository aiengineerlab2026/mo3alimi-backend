const SUB: Record<string, string> = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', m: 'ₘ', n: 'ₙ', t: 'ₜ', x: 'ₓ' };
const SUP: Record<string, string> = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ', i: 'ⁱ', T: 'ᵀ' };
const SYMBOLS: Record<string, string> = {
  times: '×', cdot: '·', div: '÷', pm: '±', le: '≤', leq: '≤', ge: '≥', geq: '≥', neq: '≠', ne: '≠', approx: '≈', infty: '∞', to: '→', rightarrow: '→',
  sum: 'Σ', prod: 'Π', partial: '∂', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ', epsilon: 'ε', varepsilon: 'ε', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', Sigma: 'Σ', phi: 'φ', omega: 'ω',
};
const script = (map: Record<string, string>, s: string) => (/^[\w+-]*$/.test(s) && Array.from(s).every((ch) => map[ch]) ? s.replace(/./g, (ch) => map[ch] ?? ch) : s);

/** Rewrites one LaTeX expression as readable Unicode text: \hat{y} = b_0 + b_1 x → ŷ = b₀ + b₁ x. */
function texToText(tex: string) {
  return tex
    .replace(/\\(?:left|right|displaystyle|,|;|!|quad)/g, ' ')
    .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, '$1')
    .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, (_, a: string, b: string) => `${a.length > 1 ? `(${a})` : a}/${b.length > 1 ? `(${b})` : b}`)
    .replace(/\\sqrt\{([^{}]*)\}/g, '√($1)')
    .replace(/\\hat\{(\w)\}|\\hat (\w)/g, (_, a?: string, b?: string) => `${a ?? b}\u0302`)
    .replace(/\\bar\{(\w)\}|\\bar (\w)/g, (_, a?: string, b?: string) => `${a ?? b}\u0304`)
    .replace(/\\([a-zA-Z]+)/g, (m, name: string) => SYMBOLS[name] ?? name)
    .replace(/_\{([^{}]*)\}|_(\w)/g, (_, a?: string, b?: string) => script(SUB, a ?? b ?? ''))
    .replace(/\^\{([^{}]*)\}|\^(\w)/g, (_, a?: string, b?: string) => script(SUP, a ?? b ?? ''))
    .replace(/[{}]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .normalize('NFC');
}

/**
 * Models write maths as LaTeX ($$…$$, $…$, \(…\), \[…\]) although the chat renders plain Markdown and the
 * narration reads the text aloud; this turns it into readable Unicode. Prices like "$5 and $10" are left alone.
 */
export function plainMath(text: string) {
  return text
    .replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (_, a?: string, b?: string) => texToText(a ?? b ?? ''))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, a: string) => texToText(a))
    .replace(/\$(?![\s\d])([^$\n]{1,120}?)(?<!\s)\$/g, (_, a: string) => texToText(a));
}
