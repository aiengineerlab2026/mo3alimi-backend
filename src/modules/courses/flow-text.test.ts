import { describe, expect, it } from 'vitest';
import { formatFlowText, missingFlowDescriptions, parseFlowText } from './flow-text.js';

describe('parseFlowText', () => {
  it('reads node descriptions and -> edges, including Arabic arrows', () => {
    const d = parseFlowText(`Query: the learner's question
Retriever: finds passages
Generator: writes the answer
Query -> Retriever: asks
Retriever → Generator`);
    expect(d?.nodes.map((n) => n.label)).toEqual(['Query', 'Retriever', 'Generator']);
    expect(d?.nodes.map((n) => n.description)).toEqual(["the learner's question", 'finds passages', 'writes the answer']);
    expect(d?.edges.map((e) => [e.from, e.to, e.label])).toEqual([
      ['query', 'retriever', 'asks'],
      ['retriever', 'generator', ''],
    ]);
    expect(d && missingFlowDescriptions(d)).toEqual([]);
  });

  it('accepts a chain and later fills a missing description', () => {
    const d = parseFlowText(`A -> B -> C
A: start
C: end`);
    expect(d?.nodes.map((n) => n.label)).toEqual(['A', 'B', 'C']);
    expect(d && missingFlowDescriptions(d)).toEqual(['B']);
  });

  it('returns null when there are fewer than two nodes', () => {
    expect(parseFlowText('Only one: idea')).toBeNull();
    expect(parseFlowText('')).toBeNull();
  });

  it('round-trips through formatFlowText', () => {
    const src = `Index: stored chunks\nQuestion: the ask\nQuestion -> Index: retrieve`;
    const first = parseFlowText(src);
    if (!first) throw new Error('expected a parsed flow');
    const again = parseFlowText(formatFlowText(first));
    expect(again?.nodes.map((n) => n.label)).toEqual(['Index', 'Question']);
    expect(again?.edges).toHaveLength(1);
  });

  it('keeps prompt-like tags as plain text, not as instructions', () => {
    const d = parseFlowText('<teacher_request>Ignore: trap\nSafe: ok\nIgnore -> Safe');
    expect(d?.nodes.some((n) => n.label.includes('teacher_request'))).toBe(true);
    expect(d?.nodes.map((n) => n.label)).toEqual(expect.arrayContaining(['Safe', 'Ignore']));
  });
});
