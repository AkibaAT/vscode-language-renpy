import { SymbolKind } from "src/analysis/occurrence";
import { location, Project, Range, rangeOf, Script } from "src/analysis/project";
import { Name, Span, Statement } from "src/parser/ast";
import { Chunk } from "src/parser/document";
import { layeredImageTag } from "src/parser/layered-image";
import { Token, tokenize, TokenKind } from "src/parser/python/tokenizer";
import { childBlocks, walk } from "src/parser/walk";

import { contains, isReturnLabel, nameOf } from "./declarations";

export type OutlineKind = SymbolKind | "menu" | "testcase";

export interface OutlineEntry extends Range {
    name: string;
    kind: OutlineKind;
    /** The name itself, inside the whole range. */
    selection: Range;
    children: OutlineEntry[];
}

export interface ProjectSymbol extends Range {
    name: string;
    kind: SymbolKind;
    path: string;
}

/** Builds a hierarchical symbol outline for a script. */
export function outline(project: Project, script: Script): OutlineEntry[] {
    return script.document.chunks.flatMap((chunk) => new ChunkOutline(project, script, chunk).entries(chunk.statements));
}

class ChunkOutline {
    constructor(
        private readonly project: Project,
        private readonly script: Script,
        private readonly chunk: Chunk
    ) {}

    entries(statements: Statement[]): OutlineEntry[] {
        return statements.flatMap((node) => {
            const children = childBlocks(node).flatMap((block) => this.entries(block));
            const own = this.declaration(node);
            if (own) return [{ ...own, children }];
            return node.kind === "python" ? this.python(node) : children;
        });
    }

    private declaration(node: Statement): OutlineEntry | null {
        switch (node.kind) {
            case "label":
                return this.entry(node, node.fullName, node.name, "label");
            case "menu":
                return this.entry(node, node.fullName, node.name, "menu");
            case "screen":
                return this.entry(node, node.name?.text, node.name, "screen");
            case "style":
                return this.entry(node, node.name?.text, node.name, "style");
            case "testcase":
            case "testsuite":
                return this.entry(node, node.name?.text, node.name, "testcase");
            case "define":
            case "default":
            case "transform": {
                const kind = node.kind === "transform" ? "transform" : this.kindAt(node.path[node.path.length - 1]);
                return this.entry(node, node.path.map(({ text }) => text).join("."), joined(node.path), kind);
            }
            case "image":
                return this.entry(node, node.name.map(({ text }) => text).join(" "), joined(node.name), "image");
            case "user": {
                if (node.name !== "layeredimage") return null;
                const chunkSource = this.script.document.source.slice(this.chunk.start, this.chunk.end);
                const tag = layeredImageTag(chunkSource, node.rest);
                return tag ? this.entry(node, tag.text, { start: tag.start, end: tag.end }, "image") : null;
            }
            default:
                return null;
        }
    }

    private kindAt(name: Name | undefined): SymbolKind {
        const { occurrences } = this.project.indexOf(this.script, this.chunk);
        return (name && occurrences.find(({ start, role }) => start === name.start && role === "definition")?.kind) ?? "variable";
    }

    private entry(node: Span, name: string | null | undefined, selection: Span | null, kind: OutlineKind): OutlineEntry | null {
        if (!name || !selection) return null;
        const start = Math.min(node.start, selection.start);
        const range = this.range({ start, end: Math.max(node.end, selection.end) });
        return { ...range, name, kind, selection: this.range(selection), children: [] };
    }

    // Functions and classes, with methods inside their class.
    private python(node: Span): OutlineEntry[] {
        const entries: OutlineEntry[] = [];
        const classes = new Map<string, OutlineEntry>();
        const source = this.script.document.source.slice(this.chunk.start, this.chunk.end);
        let tokens: Token[] | null = null;
        for (const occurrence of this.project.indexOf(this.script, this.chunk).occurrences) {
            const { key, kind, role } = occurrence;
            const isMember = key.startsWith("member:");
            if ((kind !== "function" && kind !== "class") || role === "reference" || !contains(node, occurrence)) continue;
            if (!isMember && !key.startsWith("store:")) continue;
            tokens ??= tokenize(source, node, false, true);
            const path = nameOf(key);
            const entry = this.entry(this.pythonBlock(source, tokens, occurrence, node.end), path.split(".").pop(), occurrence, kind);
            if (!entry) continue;
            if (kind === "class") classes.set(path, entry);
            const owner = isMember ? classes.get(path.slice(0, path.lastIndexOf("."))) : undefined;
            (owner?.children ?? entries).push(entry);
        }
        return entries;
    }

    private pythonBlock(source: string, tokens: readonly Token[], name: Span, limit: number): Span {
        const start = source.lastIndexOf("\n", name.start) + 1;
        const indent = /^[ \t]*/.exec(source.slice(start))![0].length;
        let end = limit;
        let depth = 0;
        let afterNewline = false;
        for (const token of tokens) {
            if (token.start < name.end) continue;
            if (token.kind === TokenKind.Newline) {
                afterNewline = true;
                continue;
            }
            if (token.kind === TokenKind.Indent || token.kind === TokenKind.Dedent || token.kind === TokenKind.End) continue;
            if (afterNewline && depth === 0) {
                afterNewline = false;
                const lineStart = source.lastIndexOf("\n", token.start - 1) + 1;
                if (token.start - lineStart <= indent) {
                    end = lineStart;
                    break;
                }
            } else {
                afterNewline = false;
            }
            if (token.kind === TokenKind.Operator) {
                if ("([{".includes(token.text)) depth++;
                else if (")]}".includes(token.text)) depth = Math.max(0, depth - 1);
            }
        }
        return { start: start + indent, end: Math.max(name.end, source.slice(0, end).trimEnd().length) };
    }

    private range(span: Span): Range {
        return rangeOf(this.script, this.chunk.start, span);
    }
}

function joined(names: Name[]): Span | null {
    return names.length > 0 ? { start: names[0].start, end: names[names.length - 1].end } : null;
}

const LISTED = /^(?:label|screen|image|style|store|member):/;

/** Lists top-level declarations across the project. */
export function projectSymbols(project: Project): ProjectSymbol[] {
    const symbols: ProjectSymbol[] = [];
    for (const [key, definitions] of project.allDefinitions) {
        if (!LISTED.test(key) || isReturnLabel(key)) continue;
        for (const found of definitions) {
            const { kind } = found.occurrence;
            // Classes inside of functions have no path of their own.
            const name = nameOf(key).replace(/^local-\d+\./, "");
            if (kind && kind !== "parameter") symbols.push({ ...location(found), name, kind });
        }
    }
    return symbols;
}

/** Returns the full name of a label declared on `line` (0-indexed), if any. */
export function labelAtLine(script: Script, line: number): string | null {
    const { document } = script;
    const offset = document.offsetAt({ line, character: 0 });
    const at = document.chunkIndexAt(offset);
    let found: string | null = null;
    for (const chunk of document.chunks.slice(Math.max(0, at - 1), at + 1)) {
        walk(chunk.statements, (node) => {
            if (found || node.kind !== "label" || !node.fullName || !node.name) return;
            if (document.positionAt(chunk.start + node.name.start).line === line) {
                found = node.fullName;
            }
        });
        if (found) break;
    }
    return found;
}

/** Subsequence match for outline filtering. */
export function matchesQuery(name: string, query: string): boolean {
    let at = 0;
    const text = name.toLowerCase();
    for (const char of query.toLowerCase()) {
        at = text.indexOf(char, at) + 1;
        if (at === 0) return false;
    }
    return true;
}
