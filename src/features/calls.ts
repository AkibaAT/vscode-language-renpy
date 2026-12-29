import { Found, Location, location, Project, Range, rangeOf, Script } from "src/analysis/project";
import { Position } from "src/parser/document";

import { isReturnLabel, nameOf } from "./declarations";

/** Label or screen node in the call hierarchy. */
export interface CallNode extends Location {
    key: string;
    name: string;
    kind: "label" | "screen";
}

interface CallEdge {
    node: CallNode;
    /** Source ranges of the call sites. */
    ranges: Range[];
}

// Statements that execute sequentially across label boundaries.
const FLOW = new Set([
    "call",
    "camera",
    "error",
    "hide",
    "if",
    "jump",
    "label",
    "menu",
    "pass",
    "python",
    "return",
    "say",
    "scene",
    "show",
    "show layer",
    "user",
    "while",
    "with",
]);

export function callNodeAt(project: Project, script: Script, position: Position): CallNode | null {
    for (const { key } of project.resolve(script.path, position)) {
        const [found] = isNode(key) ? project.lookup(key) : [];
        if (found) return callNode(found);
    }
    return null;
}

export function incomingCalls(project: Project, key: string): CallEdge[] {
    return edges(project, (from, to) => (to === key ? from : null));
}

export function outgoingCalls(project: Project, key: string): CallEdge[] {
    return edges(project, (from, to) => (from === key ? to : null));
}

/** Yields all control-flow edges between labels and screens. */
export function* steps(project: Project): Generator<{ from: string; to: string; use: Found }> {
    for (const script of project.allScripts) {
        let label: string | null = null;
        for (const chunk of script.document.chunks) {
            const [root] = chunk.statements;
            if (!root) continue;
            const isFlow = FLOW.has(root.kind);
            const names = [...project.indexOf(script, chunk).occurrences].sort((a, b) => a.start - b.start);
            let owner: string | null = isFlow ? label : null;
            for (const occurrence of names) {
                const { key, role } = occurrence;
                if (!isNode(key)) continue;
                if (role === "definition") {
                    if (!isReturnLabel(key)) owner = key;
                } else if (role === "reference" && owner) {
                    yield { from: owner, to: key, use: { script, chunk, index: project.indexOf(script, chunk), occurrence } };
                }
            }
            if (isFlow) label = owner;
        }
    }
}

function edges(project: Project, other: (from: string, to: string) => string | null): CallEdge[] {
    const found = new Map<string, Range[]>();
    for (const { from, to, use } of steps(project)) {
        const key = other(from, to);
        if (!key) continue;
        const range = rangeOf(use.script, use.chunk.start, use.occurrence);
        const list = found.get(key);
        if (list) list.push(range);
        else found.set(key, [range]);
    }
    return [...found].flatMap(([key, ranges]) => {
        const [definition] = project.lookup(key);
        return definition ? [{ node: callNode(definition), ranges }] : [];
    });
}

function isNode(key: string): boolean {
    return key.startsWith("label:") || key.startsWith("screen:");
}

function callNode(found: Found): CallNode {
    const { key } = found.occurrence;
    return { ...location(found), key, name: nameOf(key), kind: key.startsWith("label:") ? "label" : "screen" };
}
