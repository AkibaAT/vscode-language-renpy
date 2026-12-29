import type { StoryGraph } from "src/features/story-graph";

// Node count threshold above which only a local subgraph is rendered.
const WHOLE = 600;
const PART = 250;

export interface Part extends StoryGraph {
    /** Count of omitted neighbors for a truncated node. */
    hidden: Map<string, number>;
}

/** Returns the full graph if small enough, or a BFS neighborhood around the target node. */
export function partAround(graph: StoryGraph, focus: string): Part {
    if (graph.nodes.length <= WHOLE) return { ...graph, hidden: new Map() };

    const neighbors = new Map<string, Set<string>>(graph.nodes.map(({ id }) => [id, new Set()]));
    for (const { from, to } of graph.edges) {
        const fromSet = neighbors.get(from);
        const toSet = neighbors.get(to);
        if (!fromSet || !toSet) continue;
        fromSet.add(to);
        toSet.add(from);
    }
    const startId = neighbors.has(focus) ? focus : graph.nodes[0]?.id;
    const shown = new Set(startId ? [startId] : []);
    for (const id of shown) {
        if (shown.size >= PART) break;
        for (const next of neighbors.get(id) ?? []) if (shown.size < PART) shown.add(next);
    }
    const hidden = new Map<string, number>();
    for (const id of shown) {
        const amount = [...(neighbors.get(id) ?? [])].filter((next) => !shown.has(next)).length;
        if (amount) hidden.set(id, amount);
    }
    return {
        nodes: graph.nodes.filter(({ id }) => shown.has(id)),
        edges: graph.edges.filter(({ from, to }) => shown.has(from) && shown.has(to)),
        hidden,
    };
}
