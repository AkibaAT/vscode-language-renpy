import { Graph, layout as arrange } from "@dagrejs/dagre";

import type { StoryEdge, StoryGraph, StoryNode } from "src/features/story-graph";

export interface Size {
    width: number;
    height: number;
}

export interface Point {
    x: number;
    y: number;
}

/** Positions are the centers of their boxes. */
export interface PlacedNode extends Size, Point {
    node: StoryNode;
}

export interface PlacedEdge {
    edge: StoryEdge;
    points: Point[];
    /** The center of the condition. */
    label: Point | null;
}

export interface Layout extends Size {
    nodes: PlacedNode[];
    edges: PlacedEdge[];
}

// Spacing between disconnected graph components.
const GAP = 90;

/** Lays out connected components with the start component first, followed by rows below. */
export function layout({ nodes, edges }: StoryGraph, sizeOf: (id: string) => Size, sizeOfLabel: (edge: StoryEdge) => Size | null): Layout {
    const parts = split(nodes, edges).map((part) => place(part, sizeOf, sizeOfLabel));
    const rowWidth = Math.max(1400, parts[0]?.width ?? 0);
    const result: Layout = { nodes: [], edges: [], width: 0, height: 0 };
    let x = 0;
    let y = 0;
    let rowHeight = 0;
    for (const [index, part] of parts.entries()) {
        if (index === 1 || (x > 0 && x + part.width > rowWidth)) {
            x = 0;
            y += rowHeight + GAP;
            rowHeight = 0;
        }
        const move = (point: Point) => ({ x: point.x + x, y: point.y + y });
        result.nodes.push(...part.nodes.map((node) => ({ ...node, ...move(node) })));
        result.edges.push(...part.edges.map(({ edge, points, label }) => ({ edge, points: points.map(move), label: label && move(label) })));
        result.width = Math.max(result.width, x + part.width);
        x += part.width + GAP;
        rowHeight = Math.max(rowHeight, part.height);
        result.height = y + rowHeight;
    }
    return result;
}

// Splits into connected components, ordered with start first, then descending size.
function split(nodes: StoryNode[], edges: StoryEdge[]): StoryGraph[] {
    const parents = new Map(nodes.map(({ id }) => [id, id]));
    const root = (id: string): string => {
        let at = id;
        while (parents.get(at) !== at) {
            parents.set(at, parents.get(parents.get(at)!)!);
            at = parents.get(at)!;
        }
        return at;
    };
    for (const { from, to } of edges) {
        if (!parents.has(from) || !parents.has(to)) continue;
        parents.set(root(from), root(to));
    }

    const parts = new Map<string, StoryGraph>();
    const partOf = (id: string) => {
        const key = root(id);
        const part = parts.get(key) ?? { nodes: [], edges: [] };
        parts.set(key, part);
        return part;
    };
    for (const node of nodes) partOf(node.id).nodes.push(node);
    for (const edge of edges) {
        if (!parents.has(edge.from) || !parents.has(edge.to)) continue;
        partOf(edge.from).edges.push(edge);
    }
    const rank = (part: StoryGraph) => (part.nodes.some(({ isStart }) => isStart) ? Infinity : part.nodes.length);
    return [...parts.values()].sort((a, b) => (rank(a) === rank(b) ? 0 : rank(b) - rank(a)));
}

function place({ nodes, edges }: StoryGraph, sizeOf: (id: string) => Size, sizeOfLabel: (edge: StoryEdge) => Size | null): Layout {
    const graph = new Graph({ multigraph: true });
    graph.setGraph({
        rankdir: "TB",
        nodesep: 36,
        ranksep: 46,
        edgesep: 18,
        ranker: "network-simplex",
    });
    for (const { id } of nodes) graph.setNode(id, { ...sizeOf(id) });
    for (const [index, edge] of edges.entries()) {
        graph.setEdge(
            edge.from,
            edge.to,
            { ...(sizeOfLabel(edge) ?? { width: 0, height: 0 }), labelpos: "c", weight: edge.kind === "call" ? 1 : 2 },
            `${index}`
        );
    }
    arrange(graph);

    const { width = 0, height = 0 } = graph.graph() as Partial<Size>;
    const placedNodes = nodes.map((node) => ({ node, ...(graph.node(node.id) as Size & Point) }));
    const placedEdges = edges.map((edge, index) => {
        const { points = [], x, y } = graph.edge(edge.from, edge.to, `${index}`) as { points?: Point[] } & Partial<Point>;
        return { edge, points, label: edge.condition && x !== undefined && y !== undefined ? { x, y } : null };
    });
    const result = { nodes: placedNodes, edges: placedEdges, width, height };
    return isMirrored(result) ? mirror(result) : result;
}

// True if outgoing edges mostly cross right-to-left.
function isMirrored({ nodes, edges }: Layout): boolean {
    const at = new Map(nodes.map(({ node, x }) => [node.id, x]));
    const last = new Map<string, number>();
    let balance = 0;
    for (const { from, to } of edges.map(({ edge }) => edge)) {
        const x = at.get(to)!;
        if (last.has(from)) balance += Math.sign(x - last.get(from)!);
        last.set(from, x);
    }
    return balance < 0;
}

function mirror({ nodes, edges, width, height }: Layout): Layout {
    const flip = <P extends Point>(point: P): P => ({ ...point, x: width - point.x });
    return {
        nodes: nodes.map(flip),
        edges: edges.map(({ edge, points, label }) => ({ edge, points: points.map(flip), label: label && flip(label) })),
        width,
        height,
    };
}
