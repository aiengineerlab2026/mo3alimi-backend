import { z } from 'zod';

export const DIAGRAM_KINDS = ['flowchart', 'architecture', 'timeline', 'mindmap', 'chart', 'comparison', 'decision_tree', 'relationship'] as const;
/** What a node is, so it is coloured and iconed by meaning rather than by position. */
export const NODE_TYPES = ['input', 'process', 'database', 'decision', 'output', 'model', 'actor', 'concept', 'note'] as const;
/** Allowlisted icons (rendered from the app's own icon set; never a URL or markup). */
export const NODE_ICONS = ['file', 'database', 'cpu', 'brain', 'user', 'search', 'message', 'settings', 'cloud', 'lock', 'book', 'chart', 'check', 'alert', 'clock', 'layers', 'globe', 'code'] as const;
export const CHART_TYPES = ['bar', 'line', 'area', 'pie'] as const;
export type DiagramKind = (typeof DIAGRAM_KINDS)[number];

const SLUG = /^[a-z][a-z0-9_]{0,31}$/;
const GEOMETRIC = /[\u2500-\u25FF\u{1F532}-\u{1F53D}\u{1F780}-\u{1F7FF}\u2023]/gu;

/** Plain text only: no markup, no decorative geometry. */
export function diagramText(s: string, max: number) {
  return s
    .replace(GEOMETRIC, '')
    .replace(/<[^>]*>/g, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function slugId(raw: string, fallback: string) {
  const t = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^[0-9]/, 'n$&')
    .slice(0, 32);
  return SLUG.test(t) ? t : fallback;
}

function uniqueId(raw: string, used: Set<string>, fallback: string) {
  let id = slugId(raw, fallback);
  let n = 2;
  const base = id;
  while (used.has(id)) {
    id = `${base.slice(0, 28)}_${n++}`;
  }
  used.add(id);
  return id;
}

export const diagramNodeSchema = z.object({
  id: z.string().min(1).max(40),
  label: z.string().min(1).max(80),
  description: z.string().max(400).default(''),
  type: z.enum(NODE_TYPES).default('process'),
  icon: z.enum(NODE_ICONS).nullable().default(null),
  group: z.string().max(40).default('').describe('Optional group, layer or swimlane label shared by related nodes (e.g. "Offline indexing"). Empty when none.'),
  purpose: z.string().max(200).default('').describe('Why this element exists, in one short sentence. Empty when obvious.'),
  input: z.string().max(200).default('').describe('What goes into it, when it transforms something. Empty otherwise.'),
  output: z.string().max(200).default('').describe('What comes out of it, when it transforms something. Empty otherwise.'),
  example: z.string().max(200).default('').describe('A concrete example from the lesson scenario. Empty when none fits.'),
});
export const diagramEdgeSchema = z.object({
  id: z.string().min(1).max(40),
  from: z.string().min(1).max(40),
  to: z.string().min(1).max(40),
  label: z.string().max(60).default(''),
});
export const chartPointSchema = z.object({
  label: z.string().min(1).max(40),
  value: z.number(),
});
export const chartSeriesSchema = z.object({
  name: z.string().min(1).max(40),
  points: z.array(chartPointSchema).min(1).max(24),
});

/** LLM and stored shape. Invalid charts/edges are dropped in bindDiagrams, not here, so a bad diagram cannot fail the whole lesson. */
export const sectionDiagramSchema = z.object({
  id: z.string().min(1).max(40),
  kind: z.enum(DIAGRAM_KINDS),
  title: z.string().min(1).max(120),
  nodes: z.array(diagramNodeSchema).max(24).default([]),
  edges: z.array(diagramEdgeSchema).max(48).default([]),
  series: z.array(chartSeriesSchema).max(6).default([]),
  chartType: z.enum(CHART_TYPES).default('bar').describe('Charts only: bar to compare categories, line or area for change over an ordered axis (time, size), pie for parts of one whole.'),
  citedExcerpts: z.array(z.string().max(300)).max(10).default([]),
});
export type SectionDiagram = z.output<typeof sectionDiagramSchema>;

/**
 * One narration segment's highlight. The model anchors it with `quote` (an exact phrase from the part's content);
 * the server turns that into `at` (character offset into the content), which is what is stored and played.
 * `at` = -1 means not anchored yet; unanchored cues are dropped.
 */
export const diagramCueSchema = z.object({
  at: z.number().int().min(-1).max(8000).default(-1),
  quote: z.string().max(240).optional().describe('An exact phrase copied from "content" where these elements start being explained.'),
  nodes: z.array(z.string().max(40)).max(12).default([]),
  edges: z.array(z.string().max(40)).max(12).default([]),
});
export type DiagramCue = z.output<typeof diagramCueSchema>;

export const diagramFocusSchema = z.object({
  diagramId: z.string().min(1).max(40),
  nodes: z.array(z.string().max(40)).max(24).default([]),
  edges: z.array(z.string().max(40)).max(48).default([]),
  cues: z.array(diagramCueSchema).max(20).default([]),
});
export type DiagramFocus = z.output<typeof diagramFocusSchema>;

export const putDiagramBody = sectionDiagramSchema.omit({ id: true });

function uniq(ids: string[]) {
  return [...new Set(ids)];
}

export function bindFocus(focus: DiagramFocus | null | undefined, diagrams: SectionDiagram[]): DiagramFocus | null {
  if (!focus) return null;
  const d = diagrams.find((x) => x.id === focus.diagramId);
  if (!d) return null;
  const nodeSet = new Set(d.nodes.map((n) => n.id));
  const edgeSet = new Set(d.edges.map((e) => e.id));
  const nodes = uniq(focus.nodes.filter((id) => nodeSet.has(id)));
  const edges = uniq(focus.edges.filter((id) => edgeSet.has(id)));
  const cues = focus.cues
    .filter((c) => c.at >= 0)
    .map((c) => ({
      at: c.at,
      nodes: uniq(c.nodes.filter((id) => nodeSet.has(id))),
      edges: uniq(c.edges.filter((id) => edgeSet.has(id))),
    }))
    .filter((c) => c.nodes.length || c.edges.length)
    .sort((a, b) => a.at - b.at)
    .slice(0, 20);
  // The part's elements: what it names, plus whatever its segments highlight.
  const allNodes = uniq([...nodes, ...cues.flatMap((c) => c.nodes)]);
  const allEdges = uniq([...edges, ...cues.flatMap((c) => c.edges)]);
  // Nothing in the diagram matches what the part explains: no diagram (chat only), never an arbitrary highlight.
  if (!allNodes.length && !allEdges.length && d.kind !== 'chart') return null;
  return { diagramId: d.id, nodes: allNodes, edges: allEdges, cues };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Turns each cue's quote into a character offset in `text` (the part's content), so a highlight starts exactly
 * where its explanation does. Cues whose quote isn't in the text are dropped; quote-less cues keep a valid `at`.
 */
export function anchorCues(focus: DiagramFocus | null | undefined, text: string): DiagramFocus | null {
  if (!focus) return null;
  const lower = text.toLowerCase();
  const cues = focus.cues.flatMap((c) => {
    const q = c.quote?.trim();
    if (q) {
      let at = text.indexOf(q);
      if (at < 0) at = lower.indexOf(q.toLowerCase());
      if (at < 0) {
        // Whitespace or line-break differences only: the first few words, any spacing, in the original text.
        const words = q.split(/\s+/).slice(0, 5);
        at = words.join(' ').length >= 8 ? text.search(new RegExp(words.map(escapeRe).join('\\s+'), 'i')) : -1;
      }
      return at >= 0 ? [{ at, nodes: c.nodes, edges: c.edges }] : [];
    }
    return c.at >= 0 && c.at < Math.max(1, text.length) ? [{ at: c.at, nodes: c.nodes, edges: c.edges }] : [];
  });
  return { ...focus, cues };
}

export function bindCues(cues: DiagramCue[] | undefined, diagram: SectionDiagram | null): DiagramCue[] | undefined {
  if (!cues?.length || !diagram) return undefined;
  const nodeSet = new Set(diagram.nodes.map((n) => n.id));
  const edgeSet = new Set(diagram.edges.map((e) => e.id));
  const next = cues
    .filter((c) => c.at >= 0)
    .map((c) => ({
      at: c.at,
      nodes: uniq(c.nodes.filter((id) => nodeSet.has(id))),
      edges: uniq(c.edges.filter((id) => edgeSet.has(id))),
    }))
    .filter((c) => c.nodes.length || c.edges.length)
    .slice(0, 20);
  return next.length ? next : undefined;
}

/**
 * Drops invented charts (no cited numbers), dangling edges, duplicate ids and empty graphs.
 * `cite` remaps excerpt ids (R1) to source labels; unknown ids are dropped.
 */
export function bindDiagrams<P extends { diagramFocus?: DiagramFocus | null }>(
  raw: unknown,
  parts: P[],
  opts: { cite?: (ids: string[]) => string[]; requireChartCitations?: boolean } = {},
): { diagrams: SectionDiagram[]; parts: P[] } {
  const parsed = z.array(sectionDiagramSchema).max(6).safeParse(Array.isArray(raw) ? raw.slice(0, 6) : []);
  const incoming = parsed.success ? parsed.data : [];
  const used = new Set<string>();
  const diagrams: SectionDiagram[] = [];
  const idMap = new Map<string, string>();
  const nodeMaps = new Map<string, Map<string, string>>();
  const edgeMaps = new Map<string, Map<string, string>>();

  for (const [i, d] of incoming.entries()) {
    const id = uniqueId(d.id, used, `d${i + 1}`);
    idMap.set(d.id, id);
    const nodeUsed = new Set<string>();
    const nodeMap = new Map<string, string>();
    const nodes = d.nodes.flatMap((n, j) => {
      const label = diagramText(n.label, 80);
      if (!label) return [];
      const nid = uniqueId(n.id, nodeUsed, `n${j + 1}`);
      nodeMap.set(n.id, nid);
      return [
        {
          id: nid,
          label,
          description: diagramText(n.description, 400),
          type: n.type,
          icon: n.icon,
          group: diagramText(n.group, 40),
          purpose: diagramText(n.purpose, 200),
          input: diagramText(n.input, 200),
          output: diagramText(n.output, 200),
          example: diagramText(n.example, 200),
        },
      ];
    });
    nodeMaps.set(id, nodeMap);
    const edgeUsed = new Set<string>();
    const edgeMap = new Map<string, string>();
    const edges = d.edges.flatMap((e, j) => {
      const from = nodeMap.get(e.from);
      const to = nodeMap.get(e.to);
      if (!from || !to) return [];
      const eid = uniqueId(e.id || `${from}_${to}`, edgeUsed, `e${j + 1}`);
      edgeMap.set(e.id, eid);
      return [{ id: eid, from, to, label: diagramText(e.label, 60) }];
    });
    edgeMaps.set(id, edgeMap);
    const cited = opts.cite ? opts.cite(d.citedExcerpts) : d.citedExcerpts.map((s) => diagramText(s, 300)).filter(Boolean);
    const series =
      d.kind === 'chart'
        ? d.series
            .map((s) => ({
              name: diagramText(s.name, 40),
              points: s.points
                .map((p) => ({ label: diagramText(p.label, 40), value: p.value }))
                .filter((p) => p.label && Number.isFinite(p.value))
                .slice(0, 24),
            }))
            .filter((s) => s.name && s.points.length)
            .slice(0, 6)
        : [];
    if (d.kind === 'chart') {
      if (!series.length) continue;
      if (opts.requireChartCitations !== false && !cited.length) continue;
    } else if (nodes.length < 2) {
      continue;
    }
    diagrams.push({
      id,
      kind: d.kind,
      title: diagramText(d.title, 120) || id,
      nodes,
      edges,
      series,
      chartType: d.chartType,
      citedExcerpts: cited.slice(0, 10),
    });
  }

  const remapped = diagrams;
  const nextParts = parts.map((p) => {
    const rawFocus = p.diagramFocus;
    if (!rawFocus) return { ...p, diagramFocus: null };
    const mappedId = idMap.get(rawFocus.diagramId) ?? rawFocus.diagramId;
    const d = remapped.find((x) => x.id === mappedId);
    if (!d) return { ...p, diagramFocus: null };
    const nodeMap = nodeMaps.get(d.id);
    const edgeMap = edgeMaps.get(d.id);
    const knownNodes = new Set(d.nodes.map((n) => n.id));
    const nodes = uniq(
      rawFocus.nodes.map((nid) => nodeMap?.get(nid) ?? (knownNodes.has(nid) ? nid : undefined)).filter((x): x is string => !!x),
    );
    const knownEdges = new Set(d.edges.map((e) => e.id));
    const edges = uniq(
      rawFocus.edges.map((eid) => edgeMap?.get(eid) ?? (knownEdges.has(eid) ? eid : undefined)).filter((x): x is string => !!x),
    );
    const cues = rawFocus.cues.map((c) => ({
      ...c,
      nodes: uniq(c.nodes.map((nid) => nodeMap?.get(nid) ?? (knownNodes.has(nid) ? nid : undefined)).filter((x): x is string => !!x)),
      edges: uniq(c.edges.map((eid) => edgeMap?.get(eid) ?? (knownEdges.has(eid) ? eid : undefined)).filter((x): x is string => !!x)),
    }));
    return { ...p, diagramFocus: bindFocus({ diagramId: d.id, nodes, edges, cues }, remapped) };
  });

  return { diagrams: remapped, parts: nextParts };
}

type Focused = { diagramFocus?: DiagramFocus | null };

/** Per node/flow diagram, the nodes no part explains (not in any part's focus or cues). Notes are annotations and exempt. */
export function unmappedNodes(diagrams: readonly SectionDiagram[], parts: readonly Focused[]) {
  const used = new Map<string, Set<string>>();
  for (const f of parts.map((p) => p.diagramFocus)) {
    if (!f) continue;
    const ids = used.get(f.diagramId) ?? new Set<string>();
    for (const n of [...f.nodes, ...f.cues.flatMap((c) => c.nodes)]) ids.add(n);
    used.set(f.diagramId, ids);
  }
  return diagrams
    .filter((d) => d.kind !== 'chart')
    .map((d) => ({ diagramId: d.id, nodes: d.nodes.filter((n) => n.type !== 'note' && !used.get(d.id)?.has(n.id)).map((n) => n.id) }))
    .filter((x) => x.nodes.length);
}

/** Drops nodes no part explains (and their edges); a diagram left with fewer than 2 nodes goes, and parts lose focus on it. */
export function pruneUnmapped<P extends Focused>(diagrams: SectionDiagram[], parts: P[]): { diagrams: SectionDiagram[]; parts: P[] } {
  const gone = new Map(unmappedNodes(diagrams, parts).map((x) => [x.diagramId, new Set(x.nodes)]));
  if (!gone.size) return { diagrams, parts };
  const kept = diagrams.flatMap((d) => {
    const g = gone.get(d.id);
    if (!g) return [d];
    const nodes = d.nodes.filter((n) => !g.has(n.id));
    if (nodes.length < 2) return [];
    const ids = new Set(nodes.map((n) => n.id));
    return [{ ...d, nodes, edges: d.edges.filter((e) => ids.has(e.from) && ids.has(e.to)) }];
  });
  return { diagrams: kept, parts: parts.map((p) => ({ ...p, diagramFocus: bindFocus(p.diagramFocus, kept) })) };
}

export function readDiagrams(v: unknown): SectionDiagram[] {
  return bindDiagrams(v, []).diagrams;
}
