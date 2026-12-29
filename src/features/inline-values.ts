import { SymbolKind } from "src/analysis/occurrence";
import { Project, Range, Script } from "src/analysis/project";
import { ENGINE_NAMESPACES, PYTHON_BUILTINS } from "src/parser/python/constants";
import { walk } from "src/parser/walk";

import { engineEntry } from "./engine-reference";

export interface InlineValueVariable extends Range {
    name: string;
}

const SKIP_NAMES = new Set([...ENGINE_NAMESPACES, ...PYTHON_BUILTINS, "ui", "im", "self", "cls"]);

const SKIP_KINDS = new Set<SymbolKind | null>(["character", "function", "class", "transform", "label", "screen", "image", "style"]);

function isTrackedKey(key: string): boolean {
    if (key.startsWith("local:")) return !key.slice("local:".length).includes(".");
    if (!key.startsWith("store:")) return false;
    return !key.slice("store:".length).includes(".");
}

/** Collects variable lookup ranges within a visible line range for debugger inline values. */
export function inlineValueVariables(project: Project, script: Script, firstLine: number, lastLine: number): InlineValueVariable[] {
    const parsed = script.document;
    const source = parsed.source;
    const variables: InlineValueVariable[] = [];
    const seen = new Map<number, Set<string>>();
    const resolvedKinds = new Map<string, SymbolKind | null>();

    const resolveKind = (key: string): SymbolKind | null => {
        if (resolvedKinds.has(key)) return resolvedKinds.get(key)!;
        const kind = project.lookup(key).find((found) => found.occurrence.kind !== null)?.occurrence.kind ?? null;
        resolvedKinds.set(key, kind);
        return kind;
    };

    for (const chunk of parsed.chunks) {
        if (chunk.end === chunk.start) continue;

        const chunkEndLine = parsed.positionAt(chunk.end - 1).line;
        if (chunkEndLine < firstLine) continue;
        if (chunk.line > lastLine) break;

        const speakers = new Set<string>();
        walk(chunk.statements, (node) => {
            if (node.kind === "say" && node.who) {
                speakers.add(`${node.who.start}:${node.who.end}`);
            }
        });

        const index = project.indexOf(script, chunk);
        for (const occurrence of index.occurrences) {
            if (!isTrackedKey(occurrence.key)) continue;
            if (SKIP_KINDS.has(occurrence.kind)) continue;
            const resolved = occurrence.kind === null ? resolveKind(occurrence.key) : occurrence.kind;
            if (occurrence.kind === null && SKIP_KINDS.has(resolved)) continue;
            if (speakers.has(`${occurrence.start}:${occurrence.end}`)) continue;

            const absStart = chunk.start + occurrence.start;
            const absEnd = chunk.start + occurrence.end;
            const start = parsed.positionAt(absStart);
            const end = parsed.positionAt(absEnd);
            if (start.line !== end.line) continue;
            if (start.line < firstLine || start.line > lastLine) continue;

            const name = source.slice(absStart, absEnd);
            if (!name || SKIP_NAMES.has(name)) continue;
            if (occurrence.key.startsWith("store:") && occurrence.kind === null && !resolved) {
                const entry = engineEntry(name);
                if (entry && (entry.kind === "function" || entry.kind === "class")) continue;
            }

            let onLine = seen.get(start.line);
            if (!onLine) {
                onLine = new Set<string>();
                seen.set(start.line, onLine);
            }
            if (onLine.has(name)) continue;
            onLine.add(name);

            variables.push({ name, start, end });
        }
    }

    return variables;
}
