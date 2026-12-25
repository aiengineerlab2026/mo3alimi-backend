import { describe, expect, it } from 'vitest';
import { plainMath } from './plain-math.js';

describe('plainMath', () => {
  it('turns LaTeX into readable text', () => {
    expect(plainMath('the line:\n\n$$\\hat{y} = b_0 + b_1 x$$')).toBe('the line:\n\nŷ = b₀ + b₁ x');
    expect(plainMath('- **$\\hat{y}$ (Prediction)**: score when ($x = 0$).')).toBe('- **ŷ (Prediction)**: score when (x = 0).');
    expect(plainMath('\\(x^2 \\times \\frac{a}{2}\\) and $\\beta_{12}$')).toBe('x² × a/2 and β₁₂');
  });

  it('leaves prices and plain text alone', () => {
    expect(plainMath('It costs $5 and $10.')).toBe('It costs $5 and $10.');
    expect(plainMath('No maths here.')).toBe('No maths here.');
  });
});
