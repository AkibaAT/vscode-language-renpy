import { SymbolKind } from "src/analysis/occurrence";
import { Found, Project, Script } from "src/analysis/project";
import { ENGINE_NAMESPACES } from "src/parser/python/constants";
import { walk } from "src/parser/walk";

import { kindOf, nameOf } from "./declarations";
import { engineEntry, engineModules } from "./engine-reference";

export const tokenTypes = [
    "label",
    "class",
    "enum",
    "type",
    "function",
    "variable",
    "parameter",
    "property",
    "method",
    "namespace",
    "keyword",
] as const;
export const tokenModifiers = ["definition", "defaultLibrary"] as const;

type TokenType = (typeof tokenTypes)[number];

interface NameToken {
    start: number;
    end: number;
    type: TokenType;
    modifiers: number;
}

const DEFINITION = 1;
const LIBRARY = 2;
const TYPES: Record<SymbolKind, TokenType> = {
    label: "label",
    screen: "class",
    image: "enum",
    style: "type",
    transform: "function",
    character: "variable",
    variable: "variable",
    function: "function",
    class: "class",
    parameter: "parameter",
};
const STORES = ENGINE_NAMESPACES;

/** Identifiers needing semantic highlighting beyond the TextMate grammar. */
export function semanticTokens(project: Project, script: Script, fromLine = 0, toLine = Infinity): number[] {
    const { document } = script;
    const data: number[] = [];
    let line = 0;
    let character = 0;
    for (const chunk of document.chunks) {
        if (chunk.line > toLine) break;
        const next = document.positionAt(chunk.end).line;
        if (next < fromLine) continue;
        for (const token of chunkTokens(project, script, chunk)) {
            const start = document.positionAt(chunk.start + token.start);
            if (start.line < fromLine || start.line > toLine) continue;
            data.push(
                start.line - line,
                start.line === line ? start.character - character : start.character,
                token.end - token.start,
                tokenTypes.indexOf(token.type),
                token.modifiers
            );
            ({ line, character } = start);
        }
    }
    return data;
}

function chunkTokens(project: Project, script: Script, chunk: Found["chunk"]): NameToken[] {
    const text = script.document.source.slice(chunk.start, chunk.end);
    const index = project.indexOf(script, chunk);
    const tokens = new Map<number, NameToken>();
    for (const { key, kind, role, start, end } of index.occurrences) {
        const type = tokenType(project, key, kind);
        if (!type || (tokens.has(start) && type.type === "parameter")) continue;
        const modifiers = (role === "definition" ? DEFINITION : 0) | (type.isLibrary ? LIBRARY : 0);
        // An image name may span several lines.
        for (const word of text.slice(start, end).matchAll(/\S+/g)) {
            const at = start + word.index;
            tokens.set(at, { start: at, end: at + word[0].length, type: type.type, modifiers });
        }
    }
    walk(chunk.statements, (node) => {
        if (node.kind !== "user" || !project.registry.statement(node.name)?.isFromGame) return;
        const spanLength = Math.max(node.name.length, /^\S+/.exec(text.slice(node.start))?.[0].length ?? 0);
        tokens.set(node.start, {
            start: node.start,
            end: node.start + spanLength,
            type: "keyword",
            modifiers: 0,
        });
    });

    const sorted = [...tokens.values()].sort((a, b) => a.start - b.start);
    const nonOverlapping: NameToken[] = [];
    let lastEnd = -1;
    for (const token of sorted) {
        if (token.start < lastEnd) continue;
        nonOverlapping.push(token);
        lastEnd = token.end;
    }
    return nonOverlapping;
}

function tokenType(project: Project, key: string, kind: SymbolKind | null): { type: TokenType; isLibrary: boolean } | null {
    const own = (type: TokenType) => ({ type, isLibrary: false });
    switch (key.slice(0, key.indexOf(":"))) {
        case "label":
        case "screen":
        case "image":
        case "style":
            return own(TYPES[key.slice(0, key.indexOf(":")) as SymbolKind]);
        case "argument":
        case "method":
            // Property names of displayables belong to the grammar.
            return /^argument:screen:/.test(key) && project.lookup(key).length === 0 ? null : own("parameter");
        default:
    }

    const canonical = project.canonical(key);
    const name = nameOf(canonical);
    const defined = kindOf(project, canonical) ?? kind;
    if (canonical.startsWith("member:")) return own(defined === "function" ? "method" : defined === "class" ? "class" : "property");
    if (canonical.startsWith("local:") && !name.includes(".")) return own(kind ? TYPES[kind] : "variable");
    if (/^(?:local|super|result):/.test(canonical)) return null;
    if (defined) return own(TYPES[defined]);
    if (STORES.has(name) || (name.startsWith("renpy.") && engineModules(name).length > 0)) return { type: "namespace", isLibrary: true };
    const entry = engineEntry(name);
    if (entry) return { type: entry.kind === "class" ? "class" : entry.kind === "function" ? "function" : "variable", isLibrary: true };
    return null;
}
