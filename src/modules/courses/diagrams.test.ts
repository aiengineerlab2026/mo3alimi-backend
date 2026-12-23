import { describe, expect, it } from 'vitest';
import { anchorCues, bindCues, bindDiagrams, bindFocus, diagramText, pruneUnmapped, sectionDiagramSchema, unmappedNodes } from './diagrams.js';

const flow = {
  id: 'cycle',
  kind: 'flowchart' as const,
  title: 'Water cycle',
  nodes: [
    { id: 'evap', label: 'Evaporation', description: 'Sun heats water' },
    { id: 'rain', label: 'Rain', description: '' },
  ],
  edges: [{ id: 'e1', from: 'evap', to: 'rain', label: 'cools' }],
  series: [],
  citedExcerpts: [],
};

describe('bindDiagrams', () => {
  it('keeps a shared flowchart and maps part focus onto its nodes', () => {
    const { diagrams, parts } = bindDiagrams([flow], [
      { diagramFocus: { diagramId: 'cycle', nodes: ['evap'], edges: ['e1'], cues: [{ at: 0, nodes: ['evap'], edges: [] }] } },
      { diagramFocus: { diagramId: 'cycle', nodes: ['rain'], edges: ['e1'], cues: [] } },
    ]);
    expect(diagrams).toHaveLength(1);
    expect(diagrams[0]?.id).toBe('cycle');
    expect(parts.map((p) => p.diagramFocus.diagramId)).toEqual(['cycle', 'cycle']);
    expect(parts.map((p) => p.diagramFocus.nodes)).toEqual([['evap'], ['rain']]);
  });

  it('drops a chart that has numbers but no citations so invented data cannot be stored', () => {
    const { diagrams } = bindDiagrams(
      [
        {
          id: 'stats',
          kind: 'chart',
          title: 'Scores',
          nodes: [],
          edges: [],
          series: [{ name: 'Test', points: [{ label: 'A', value: 12 }] }],
          citedExcerpts: [],
        },
      ],
      [],
      { requireChartCitations: true },
    );
    expect(diagrams).toEqual([]);
  });

  it('keeps a teacher-edited chart without citations', () => {
    const { diagrams } = bindDiagrams(
      [
        {
          id: 'stats',
          kind: 'chart',
          title: 'Scores',
          nodes: [],
          edges: [],
          series: [{ name: 'Test', points: [{ label: 'A', value: 12 }] }],
          citedExcerpts: [],
        },
      ],
      [],
      { requireChartCitations: false },
    );
    expect(diagrams[0]?.series[0]?.points[0]?.value).toBe(12);
  });

  it('drops dangling edges and strips markup from labels', () => {
    const { diagrams } = bindDiagrams(
      [
        {
          id: 'x',
          kind: 'flowchart',
          title: '<b>Force</b>',
          nodes: [
            { id: 'a', label: 'Mass ▼', description: '<script>' },
            { id: 'b', label: 'Accel', description: '' },
          ],
          edges: [{ id: 'ghost', from: 'a', to: 'missing', label: '' }],
          series: [],
          citedExcerpts: [],
        },
      ],
      [],
    );
    expect(diagrams[0]?.title).toBe('Force');
    expect(diagrams[0]?.nodes[0]?.label).toBe('Mass');
    expect(diagrams[0]?.nodes[0]?.description).toBe('');
    expect(diagrams[0]?.edges).toEqual([]);
  });

  it('nulls a part focus that points at a missing diagram', () => {
    const { parts } = bindDiagrams([flow], [{ diagramFocus: { diagramId: 'nope', nodes: ['evap'], edges: [], cues: [] } }]);
    expect(parts[0]?.diagramFocus).toBeNull();
  });
});

describe('diagramText', () => {
  it('strips tags and geometry', () => {
    expect(diagramText('Hello ▼ world', 80)).toBe('Hello world');
  });
});

describe('bindCues', () => {
  it('keeps only node ids that exist on the diagram', () => {
    const { diagrams } = bindDiagrams([flow], []);
    const cues = bindCues(
      [
        { at: 0, nodes: ['evap', 'ghost'], edges: ['e1'] },
        { at: 10, nodes: ['nope'], edges: [] },
      ],
      diagrams[0] ?? null,
    );
    expect(cues).toEqual([{ at: 0, nodes: ['evap'], edges: ['e1'] }]);
  });
});

describe('anchorCues', () => {
  const text = 'The sun heats the sea.\nWater  Evaporates into the air, then it rains.';
  const focus = (cues: { at?: number; quote?: string; nodes: string[] }[]) => ({
    diagramId: 'cycle', nodes: [], edges: [], cues: cues.map((c) => ({ at: c.at ?? -1, edges: [], ...c })),
  });

  it('places each cue where its quote starts: exact, any case, or different spacing', () => {
    const out = anchorCues(focus([
      { quote: 'The sun heats', nodes: ['evap'] },
      { quote: 'then it RAINS', nodes: ['rain'] },
      { quote: 'water evaporates into the air', nodes: ['evap'] },
    ]), text);
    expect(out?.cues.map((c) => c.at)).toEqual([0, text.indexOf('then it rains'), text.indexOf('Water  Evaporates')]);
  });

  it('drops cues whose quote is not in the text and quote-less cues without a valid offset', () => {
    const out = anchorCues(focus([{ quote: 'photosynthesis happens', nodes: ['evap'] }, { nodes: ['rain'] }, { at: 5, nodes: ['rain'] }]), text);
    expect(out?.cues).toEqual([{ at: 5, nodes: ['rain'], edges: [] }]);
  });
});

describe('bindFocus', () => {
  const d = sectionDiagramSchema.parse(flow);

  it('returns no diagram when the part names nothing on it (no first-nodes fallback)', () => {
    expect(bindFocus({ diagramId: 'cycle', nodes: ['ghost'], edges: [], cues: [] }, [d])).toBeNull();
  });

  it('adds the elements its cues highlight, in speaking order', () => {
    const out = bindFocus({ diagramId: 'cycle', nodes: [], edges: [], cues: [{ at: 9, nodes: ['rain'], edges: ['e1'] }, { at: 0, nodes: ['evap'], edges: [] }] }, [d]);
    expect(out).toEqual({ diagramId: 'cycle', nodes: ['evap', 'rain'], edges: ['e1'], cues: [{ at: 0, nodes: ['evap'], edges: [] }, { at: 9, nodes: ['rain'], edges: ['e1'] }] });
  });

  it('keeps semantic node types, icons, groups and the chart type', () => {
    const typed = sectionDiagramSchema.parse({ ...flow, nodes: [{ id: 'evap', label: 'Evaporation', type: 'process', icon: 'cloud', group: 'Sky' }, { id: 'rain', label: 'Rain', type: 'output' }] });
    const { diagrams } = bindDiagrams([typed], []);
    expect(diagrams[0]?.nodes).toMatchObject([{ type: 'process', icon: 'cloud', group: 'Sky' }, { type: 'output', icon: null, group: '' }]);
    expect(diagrams[0]?.chartType).toBe('bar');
  });
});

describe('node mapping validation', () => {
  const d = bindDiagrams(
    [
      {
        id: 'flow', kind: 'flowchart', title: 'Flow',
        nodes: [
          { id: 'a', label: 'A', purpose: 'Starts it', input: 'raw', output: 'clean', example: 'a bus braking' },
          { id: 'b', label: 'B' },
          { id: 'c', label: 'C' },
          { id: 'n', label: 'Side note', type: 'note' },
        ],
        edges: [{ id: 'ab', from: 'a', to: 'b' }, { id: 'bc', from: 'b', to: 'c' }],
      },
      { id: 'lonely', kind: 'flowchart', title: 'Unused', nodes: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], edges: [] },
    ],
    [],
  ).diagrams;
  const parts = [{ diagramFocus: { diagramId: 'flow', nodes: ['a'], edges: [], cues: [{ at: 0, nodes: ['b'], edges: ['ab'] }] } }];

  it('keeps node details', () => {
    expect(d[0]?.nodes[0]).toMatchObject({ purpose: 'Starts it', input: 'raw', output: 'clean', example: 'a bus braking' });
    expect(d[0]?.nodes[1]).toMatchObject({ purpose: '', example: '' });
  });

  it('lists nodes no part explains (notes exempt)', () => {
    expect(unmappedNodes(d, parts)).toEqual([
      { diagramId: 'flow', nodes: ['c'] },
      { diagramId: 'lonely', nodes: ['x', 'y'] },
    ]);
  });

  it('drops unexplained nodes with their edges, and diagrams left with fewer than two nodes', () => {
    const out = pruneUnmapped(d, parts);
    expect(out.diagrams.map((x) => x.id)).toEqual(['flow']);
    expect(out.diagrams[0]?.nodes.map((n) => n.id)).toEqual(['a', 'b', 'n']);
    expect(out.diagrams[0]?.edges.map((e) => e.id)).toEqual(['ab']);
    expect(out.parts[0]?.diagramFocus).toMatchObject({ diagramId: 'flow', nodes: ['a', 'b'] });
  });
});
