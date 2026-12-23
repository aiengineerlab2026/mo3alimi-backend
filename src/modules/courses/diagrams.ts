import { z } from 'zod';

export const DIAGRAM_KINDS = ['flowchart', 'architecture', 'timeline', 'mindmap', 'chart'] as const;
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
  citedExcerpts: z.array(z.string().max(300)).max(10).default([]),
});
export type SectionDiagram = z.output<typeof sectionDiagramSchema>;

export const diagramCueSchema = z.object({
  at: z.number().int().min(0).max(8000),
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
    .map((c) => ({
      at: c.at,
      nodes: uniq(c.nodes.filter((id) => nodeSet.has(id))),
      edges: uniq(c.edges.filter((id) => edgeSet.has(id))),
    }))
    .filter((c) => c.nodes.length || c.edges.length)
    .slice(0, 20);
  if (!nodes.length && !cues.length) {
    return { diagramId: d.id, nodes: d.nodes.map((n) => n.id).slice(0, 8), edges, cues: [] };
  }
  return { diagramId: d.id, nodes, edges, cues };
}

export function bindCues(cues: DiagramCue[] | undefined, diagram: SectionDiagram | null): DiagramCue[] | undefined {
  if (!cues?.length || !diagram) return undefined;
  const nodeSet = new Set(diagram.nodes.map((n) => n.id));
  const edgeSet = new Set(diagram.edges.map((e) => e.id));
  const next = cues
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
      return [{ id: nid, label, description: diagramText(n.description, 400) }];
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

export function readDiagrams(v: unknown): SectionDiagram[] {
  return bindDiagrams(v, []).diagrams;
}
