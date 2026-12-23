import { slugId, type SectionDiagram } from './diagrams.js';

const ARROW = /\s*(?:->|→|⇒|-->)\s*/;
const NAME_REST = /^(.+?)\s*[:：—–]\s+(.+)$/;

function splitName(raw: string): { name: string; rest: string } {
  const t = raw.trim();
  const m = NAME_REST.exec(t);
  const name = m?.[1]?.trim();
  const rest = m?.[2]?.trim();
  return name && rest !== undefined ? { name, rest } : { name: t, rest: '' };
}

function keyOf(name: string) {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Teacher shorthand for a teaching flowchart:
 *   Query: the learner's question
 *   Retriever: finds passages in the index
 *   Query -> Retriever: asks
 * Nodes need a one-line description. `->` (or →) is an edge.
 */
export function parseFlowText(raw: string, title = 'Section flow'): SectionDiagram | null {
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .slice(0, 80);
  const byKey = new Map<string, { label: string; description: string }>();
  const hops: { from: string; to: string; label: string }[] = [];

  const ensure = (name: string, description = '') => {
    const k = keyOf(name);
    if (!k) return;
    const cur = byKey.get(k);
    if (!cur) byKey.set(k, { label: name.trim().slice(0, 80), description: description.slice(0, 400) });
    else if (description && !cur.description) cur.description = description.slice(0, 400);
  };

  for (const line of lines) {
    const bits = line.split(ARROW);
    if (bits.length >= 2) {
      for (let i = 0; i < bits.length - 1; i++) {
        const from = splitName(bits[i] ?? '');
        const to = splitName(bits[i + 1] ?? '');
        if (!from.name || !to.name) continue;
        ensure(from.name, from.rest);
        ensure(to.name, i === bits.length - 2 ? '' : to.rest);
        hops.push({ from: from.name, to: to.name, label: i === bits.length - 2 ? to.rest.slice(0, 60) : '' });
      }
      continue;
    }
    const node = splitName(line);
    if (node.name && node.rest) ensure(node.name, node.rest);
  }

  const nodes = [...byKey.values()];
  if (nodes.length < 2) return null;
  const idOf = new Map<string, string>();
  const used = new Set<string>();
  const mapped = nodes.map((n, i) => {
    let id = slugId(n.label, `n${i + 1}`);
    let n2 = 2;
    const base = id;
    while (used.has(id)) id = `${base.slice(0, 28)}_${n2++}`;
    used.add(id);
    idOf.set(keyOf(n.label), id);
    return { id, label: n.label, description: n.description, type: 'process' as const, icon: null, group: '', purpose: '', input: '', output: '', example: '' };
  });
  const edgeUsed = new Set<string>();
  const edges = hops.flatMap((h, i) => {
    const from = idOf.get(keyOf(h.from));
    const to = idOf.get(keyOf(h.to));
    if (!from || !to || from === to) return [];
    let id = slugId(`${from}_${to}`, `e${i + 1}`);
    let n = 2;
    const base = id;
    while (edgeUsed.has(id)) id = `${base.slice(0, 28)}_${n++}`;
    edgeUsed.add(id);
    return [{ id, from, to, label: h.label }];
  });
  return {
    id: 'flow',
    kind: 'flowchart',
    title: title.slice(0, 120) || 'Section flow',
    nodes: mapped,
    edges,
    series: [],
    chartType: 'bar',
    citedExcerpts: [],
  };
}

export function formatFlowText(d: SectionDiagram): string {
  const label = (id: string) => d.nodes.find((n) => n.id === id)?.label ?? id;
  const nodes = d.nodes.map((n) => (n.description ? `${n.label}: ${n.description}` : n.label));
  const edges = d.edges.map((e) => (e.label ? `${label(e.from)} -> ${label(e.to)}: ${e.label}` : `${label(e.from)} -> ${label(e.to)}`));
  return [...nodes, ...edges].join('\n');
}

export function missingFlowDescriptions(d: SectionDiagram) {
  return d.nodes.filter((n) => !n.description.trim()).map((n) => n.label);
}
