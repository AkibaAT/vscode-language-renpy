import type { StoryEdge, StoryGraph, StoryNode } from "src/features/story-graph";

import { acquireHost, element as el } from "./dom";
import { Layout, layout, PlacedEdge, PlacedNode, Point, Size } from "./layout";
import type { GraphMessage, PageMessage } from "./messages";
import { Part, partAround } from "./part";

interface View extends Point {
    scale: number;
}

const SVG = "http://www.w3.org/2000/svg";
const MIN_SCALE = 0.04;
const MAX_SCALE = 2;
// The smallest scale with readable text.
const READABLE = 0.45;
const MARGIN = 48;

const host = acquireHost<PageMessage>();
const viewport = document.getElementById("viewport")!;
const canvas = document.getElementById("canvas")!;
const summary = document.getElementById("summary")!;
const zoomLevel = document.getElementById("zoom-level")!;
const search = document.getElementById("search") as HTMLInputElement;
const names = document.getElementById("names")!;

let view: View = { x: 0, y: 0, scale: 1 };
let whole: StoryGraph = { nodes: [], edges: [] };
let current: Layout | null = null;
let focus = "";
let liveId = "";
let unreachableIndex = 0;
let missingIndex = 0;
let boxes = new Map<string, HTMLElement>();
let openInNewTab = false;
let pendingDraw: { graph: Part; shouldFit: boolean } | null = null;

function count(amount: number, one: string, many = `${one}s`): string {
    return `${amount.toLocaleString()} ${amount === 1 ? one : many}`;
}

function nodeBadges(node: StoryNode, hasNext: boolean): string[] {
    const badges: string[] = [];
    if (node.id === liveId) badges.push("Playing");
    if (node.isStart) badges.push("Start");
    if (node.entry === "hook") badges.push("Engine hook");
    if (node.entry === "screen") badges.push("From screen");
    if (node.isEnding) badges.push(hasNext ? "Can end here" : "Ending");
    if (node.returns && node.kind === "label") badges.push("Returns");
    if (node.kind === "screen") badges.push("Screen");
    if (node.kind === "missing") badges.push("Not defined");
    if (node.kind === "dynamic") badges.push("Decided while running");
    if (!node.isReachable && node.kind === "label") badges.push("Never reached");
    return badges;
}

function nodeElement(node: StoryNode, hasNext: boolean, hidden: number): HTMLElement {
    const box = el("div", `node ${node.kind}`);
    box.classList.toggle("start", node.isStart);
    box.classList.toggle("live", node.id === liveId);
    box.classList.toggle("hook", node.entry === "hook");
    box.classList.toggle("from-screen", node.entry === "screen");
    box.classList.toggle("ending", node.isEnding);
    box.classList.toggle("unreachable", !node.isReachable);

    const open = (newTab: boolean) => host.postMessage({ type: "open", file: node.file, line: node.line, newTab: openInNewTab || newTab });
    const main = el("button", "node-main");
    main.type = "button";

    const badges = nodeBadges(node, hasNext);

    const title = el("span", "title", node.title || "...");
    main.append(title);
    if (node.prompt) {
        const prompt = el("span", "prompt", node.prompt);
        prompt.title = node.prompt;
        main.append(prompt);
    }
    if (node.kind === "label") {
        const place = `${node.file.split(/[\\/]/).pop()}:${node.line + 1}`;
        main.append(el("span", "place", node.words ? `${place} | ${count(node.words, "word")}` : place));
    }
    if (badges.length) {
        const row = el("span", "badges");
        row.append(...badges.map((badge) => el("span", badge === "Playing" ? "badge badge-live" : "badge", badge)));
        main.prepend(row);
    }
    if (node.file) {
        main.title = "Click to open (Ctrl/Cmd+Click to open in a new tab)";
        main.addEventListener("click", (event) => open(event.ctrlKey || event.metaKey));
    }
    box.append(main);
    if (hidden) box.append(moreElement(node.id, hidden));
    return box;
}

// Focuses the graph on a truncated node's hidden neighbors.
function moreElement(id: string, hidden: number): HTMLElement {
    const more = el("button", "more", `${hidden} more`);
    more.type = "button";
    more.title = "Show what is around here";
    more.addEventListener("click", (event) => {
        event.stopPropagation();
        goTo(id);
    });
    return more;
}

// Builds a vertical-tangent cubic Bezier SVG path through edge points.
function path({ points, label }: PlacedEdge, from: PlacedNode, to: PlacedNode): string {
    const top = from.y + from.height / 2;
    const bottom = to.y - to.height / 2;
    const inner = points.slice(1, -1);
    // Adjacent ranks insert a single midpoint needed only for edge labels.
    const between = inner.length > 1 || label ? inner : [];
    const line = bottom > top ? [{ x: from.x, y: top }, ...between, { x: to.x, y: bottom }] : points;
    if (line.length === 0) return "";
    const at = ({ x, y }: Point) => `${x.toFixed(1)} ${y.toFixed(1)}`;
    return line.slice(1).reduce(
        (text, end, index) => {
            const start = line[index];
            const y = (start.y + end.y) / 2;
            return `${text} C ${at({ x: start.x, y })} ${at({ x: end.x, y })} ${at(end)}`;
        },
        `M ${at(line[0])}`
    );
}

function draw(graph: Part, shouldFit = false): void {
    if (viewport.clientWidth === 0 || viewport.clientHeight === 0) {
        pendingDraw = { graph, shouldFit };
        return;
    }
    pendingDraw = null;
    canvas.replaceChildren();
    canvas.classList.remove("focused");
    const hasNext = new Set(graph.edges.filter(({ kind }) => kind !== "call").map(({ from }) => from));
    boxes = new Map(graph.nodes.map((node) => [node.id, nodeElement(node, hasNext.has(node.id), graph.hidden.get(node.id) ?? 0)]));
    const labels = new Map<StoryEdge, HTMLElement>();
    for (const edge of graph.edges) if (edge.condition) labels.set(edge, el("span", "condition", edge.condition));
    const lines = document.createElementNS(SVG, "svg");
    canvas.append(lines, ...boxes.values(), ...labels.values());

    const measured = new Map<HTMLElement, Size>();
    for (const box of [...boxes.values(), ...labels.values()]) measured.set(box, { width: box.offsetWidth, height: box.offsetHeight });
    current = layout(
        graph,
        (id) => measured.get(boxes.get(id)!)!,
        (edge) => (labels.has(edge) ? measured.get(labels.get(edge)!)! : null)
    );

    const placed = new Map(current.nodes.map((node) => [node.node.id, node]));
    const move = (box: HTMLElement, { x, y }: Point) => {
        const { width, height } = measured.get(box)!;
        box.style.left = `${x - width / 2}px`;
        box.style.top = `${y - height / 2}px`;
    };
    for (const node of current.nodes) move(boxes.get(node.node.id)!, node);

    lines.setAttribute("width", `${current.width}`);
    lines.setAttribute("height", `${current.height}`);
    const defs = document.createElementNS(SVG, "defs");
    const marker = document.createElementNS(SVG, "marker");
    marker.setAttribute("id", "arrow");
    marker.setAttribute("viewBox", "0 0 10 10");
    marker.setAttribute("refX", "9");
    marker.setAttribute("refY", "5");
    marker.setAttribute("markerWidth", "7");
    marker.setAttribute("markerHeight", "7");
    marker.setAttribute("markerUnits", "userSpaceOnUse");
    marker.setAttribute("orient", "auto");
    const arrowPath = document.createElementNS(SVG, "path");
    arrowPath.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
    marker.append(arrowPath);
    defs.append(marker);
    lines.append(defs);
    const around = new Map<string, Element[]>(graph.nodes.map(({ id }) => [id, [boxes.get(id)!]]));
    for (const edge of current.edges) {
        const { from, to, kind } = edge.edge;
        const line = document.createElementNS(SVG, "path");
        line.setAttribute("class", `edge ${kind}`);
        line.setAttribute("d", path(edge, placed.get(from)!, placed.get(to)!));
        line.setAttribute("marker-end", "url(#arrow)");
        lines.append(line);
        const label = labels.get(edge.edge);
        if (label && edge.label) move(label, edge.label);
        around.get(from)!.push(line, boxes.get(to)!, ...(label ? [label] : []));
        around.get(to)!.push(line, boxes.get(from)!, ...(label ? [label] : []));
    }
    for (const [id, box] of boxes) {
        const highlight = (isOn: boolean) => () => {
            canvas.classList.toggle("focused", isOn);
            around.get(id)!.forEach((item) => item.classList.toggle("near", isOn));
        };
        box.addEventListener("mouseenter", highlight(true));
        box.addEventListener("mouseleave", highlight(false));
    }

    summarize(graph);
}

function updateLiveHighlight(nextId: string): void {
    const previous = liveId;
    liveId = nextId;
    if (previous === nextId) return;
    for (const [id, isLive] of [
        [previous, false],
        [nextId, true],
    ] as const) {
        const box = id ? boxes.get(id) : undefined;
        if (!box) continue;
        box.classList.toggle("live", isLive);
        let row = box.querySelector(".badges");
        const existing = row?.querySelector(".badge-live");
        if (isLive && !existing) {
            if (!row) {
                row = el("span", "badges");
                (box.querySelector(".node-main") ?? box).prepend(row);
            }
            row.prepend(el("span", "badge badge-live", "Playing"));
        } else if (!isLive && existing) {
            existing.remove();
            if (row && !row.children.length) row.remove();
        }
    }
}

function summarize(shown: StoryGraph): void {
    const { nodes } = whole;
    const amount = (test: (node: StoryNode) => boolean) => nodes.filter(test).length;
    const unreachableNodes = nodes.filter(({ kind, isReachable }) => kind === "label" && !isReachable);
    const missingNodes = nodes.filter(({ kind }) => kind === "missing");
    const parts = [
        count(
            amount(({ kind }) => kind === "label"),
            "label"
        ),
        count(
            amount(({ kind }) => kind === "choice"),
            "choice"
        ),
        count(
            amount(({ isEnding }) => isEnding),
            "ending"
        ),
    ];
    summary.replaceChildren();
    if (!nodes.length) {
        summary.textContent = "This project has no labels.";
        return;
    }
    if (shown.nodes.length < nodes.length) parts.push(`showing the part around ${titleOf(focus)}`);
    summary.append(document.createTextNode(parts.join(" | ")));

    if (unreachableNodes.length) {
        const btn = el("button", "summary-btn summary-warn", `${unreachableNodes.length.toLocaleString()} never reached`);
        btn.title = "Cycle through labels that nothing leads to";
        btn.addEventListener("click", () => {
            const target = unreachableNodes[unreachableIndex % unreachableNodes.length];
            unreachableIndex = (unreachableIndex + 1) % unreachableNodes.length;
            if (target) goTo(target.id);
        });
        summary.append(document.createTextNode(" | "), btn);
    }
    if (missingNodes.length) {
        const btn = el("button", "summary-btn summary-bad", `${missingNodes.length.toLocaleString()} not defined`);
        btn.title = "Cycle through missing target labels";
        btn.addEventListener("click", () => {
            const target = missingNodes[missingIndex % missingNodes.length];
            missingIndex = (missingIndex + 1) % missingNodes.length;
            if (target) goTo(target.id);
        });
        summary.append(document.createTextNode(" | "), btn);
    }
}

function titleOf(id: string): string {
    return whole.nodes.find((node) => node.id === id)?.title ?? "";
}

function normalizePath(file: string): string {
    const unified = file.replaceAll("\\", "/");
    return /^[A-Za-z]:\//.test(unified) ? unified.toLowerCase() : unified;
}

// Returns the nearest enclosing label above `at`, or "" when none matches.
function findLabelAt(at: { file: string; line: number } | null): string {
    if (!at) return "";
    const labels = whole.nodes.filter(({ kind }) => kind === "label");
    const targetFile = normalizePath(at.file);
    const above = labels.filter(({ file, line }) => normalizePath(file) === targetFile && line <= at.line);
    const closest = above.reduce<StoryNode | undefined>((best, node) => (best && best.line > node.line ? best : node), undefined);
    return closest?.id ?? "";
}

// Returns the nearest enclosing label above `at`, defaulting to start.
function labelAt(at: { file: string; line: number } | null): string {
    const found = findLabelAt(at);
    if (found) return found;
    const labels = whole.nodes.filter(({ kind }) => kind === "label");
    return (labels.find(({ isStart }) => isStart) ?? labels[0] ?? whole.nodes[0])?.id ?? "";
}

// Centers the viewport on the node and loads its surrounding subgraph.
function goTo(id: string): void {
    focus = id;
    const isPart = current ? current.nodes.length < whole.nodes.length : false;
    if (isPart || !current) draw(partAround(whole, id));
    const placed = current?.nodes.find(({ node }) => node.id === id);
    if (!placed) return;
    const scale = Math.max(view.scale, 0.8);
    show({ scale, x: viewport.clientWidth / 2 - placed.x * scale, y: viewport.clientHeight / 2 - placed.y * scale });
    boxes.get(id)?.querySelector<HTMLElement>(".node-main")?.focus({ preventScroll: true });
}

function show(next: View): void {
    view = next;
    canvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    viewport.style.backgroundPosition = `${view.x}px ${view.y}px`;
    viewport.style.backgroundSize = `${24 * view.scale}px ${24 * view.scale}px`;
    viewport.classList.toggle("far", view.scale < 0.3);
    zoomLevel.textContent = `${Math.round(view.scale * 100)}%`;
}

function zoom(factor: number, { x, y }: Point): void {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
    const ratio = scale / view.scale;
    show({ scale, x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio });
}

function fit(smallest = MIN_SCALE): void {
    if (!current || current.width <= 0 || current.height <= 0) return;
    const { clientWidth: width, clientHeight: height } = viewport;
    const all = Math.min(1, (width - 2 * MARGIN) / current.width, (height - 2 * MARGIN) / current.height);
    const start = current.nodes.find(({ node }) => node.id === focus);
    if (all >= smallest || !start) {
        const scale = Math.max(MIN_SCALE, all);
        show({ scale, x: (width - current.width * scale) / 2, y: (height - current.height * scale) / 2 });
    } else {
        const scale = 0.8;
        const top = start.node.isStart ? 2 * MARGIN : height / 2;
        show({ scale, x: width / 2 - start.x * scale, y: top - (start.y - start.height / 2) * scale });
    }
}

const center = (): Point => ({ x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 });

viewport.addEventListener(
    "wheel",
    (event) => {
        event.preventDefault();
        zoom(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)), { x: event.clientX, y: event.clientY });
    },
    { passive: false }
);

let grabbed: (Point & { view: View }) | null = null;
let hasMoved = false;
viewport.addEventListener("pointerdown", ({ button, clientX: x, clientY: y }) => {
    hasMoved = false;
    if (button < 2) grabbed = { x, y, view };
});
window.addEventListener("pointermove", ({ clientX, clientY }) => {
    if (!grabbed) return;
    const move = { x: clientX - grabbed.x, y: clientY - grabbed.y };
    if (!hasMoved && Math.hypot(move.x, move.y) < 4) return;
    hasMoved = true;
    viewport.classList.add("grabbing");
    show({ ...grabbed.view, x: grabbed.view.x + move.x, y: grabbed.view.y + move.y });
});
const releaseDrag = () => {
    grabbed = null;
    viewport.classList.remove("grabbing");
    if (hasMoved) {
        // Clear the drag flag after the synthetic post-drag click so keyboard activation keeps working.
        window.setTimeout(() => {
            hasMoved = false;
        }, 0);
    }
};
window.addEventListener("pointerup", releaseDrag);
window.addEventListener("pointercancel", releaseDrag);
window.addEventListener("blur", releaseDrag);
// A drag that ends on a node is not a click.
viewport.addEventListener(
    "click",
    (event) => {
        if (!hasMoved) return;
        hasMoved = false;
        event.stopPropagation();
    },
    { capture: true }
);

document.getElementById("zoom-in")!.addEventListener("click", () => zoom(1.25, center()));
document.getElementById("zoom-out")!.addEventListener("click", () => zoom(0.8, center()));
document.getElementById("fit")!.addEventListener("click", () => fit());
const newTabButton = document.getElementById("new-tab")!;
newTabButton.addEventListener("click", () => {
    openInNewTab = !openInNewTab;
    newTabButton.setAttribute("aria-pressed", String(openInNewTab));
    newTabButton.classList.toggle("active", openInNewTab);
});

search.addEventListener("input", () => {
    if (!search.value.trim()) search.classList.remove("not-found");
});

search.addEventListener("change", () => {
    const text = search.value.trim().toLowerCase();
    if (!text) {
        search.classList.remove("not-found");
        return;
    }
    const labels = whole.nodes.filter(({ kind }) => kind === "label");
    const found = labels.find(({ title }) => title.toLowerCase() === text) ?? labels.find(({ title }) => title.toLowerCase().includes(text));
    search.classList.toggle("not-found", !found);
    if (found) goTo(found.id);
});

new ResizeObserver(() => {
    if (!pendingDraw || viewport.clientWidth === 0 || viewport.clientHeight === 0) return;
    const { graph, shouldFit } = pendingDraw;
    draw(graph);
    if (shouldFit) fit(READABLE);
}).observe(viewport);

window.addEventListener("message", ({ data }: MessageEvent<GraphMessage>) => {
    if (!data || typeof data !== "object") return;
    if (data.type === "live") {
        updateLiveHighlight(findLabelAt(data.at));
        return;
    }
    const isFirst = !current;
    whole = data.graph;
    liveId = findLabelAt(data.live);
    if (data.at || !whole.nodes.some(({ id }) => id === focus)) focus = labelAt(data.at);
    const shouldFit = isFirst || Boolean(data.at && whole.nodes.length > 0);
    draw(partAround(whole, focus), shouldFit);
    names.replaceChildren(
        ...whole.nodes.flatMap(({ kind, title }) => {
            if (kind !== "label") return [];
            const option = document.createElement("option");
            option.value = title;
            return [option];
        })
    );
    if (!pendingDraw && current && shouldFit) fit(READABLE);
});

host.postMessage({ type: "ready" });
