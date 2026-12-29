import { Found, Project, Script } from "src/analysis/project";
import { Position } from "src/parser/document";
import { splitCallArguments } from "src/parser/python/tokenizer";

import { decoratorsOf, documentationOf, parametersOf } from "./declarations";
import { engineEntry, toMarkdown } from "./engine-reference";
import { scanOpen, splitWords } from "./source-context";
import { statementSlot, takesValue } from "./statement-arguments";

interface SignatureParameter {
    /** Offsets into the signature's label. */
    start: number;
    end: number;
    documentation: string;
}

interface Signature {
    label: string;
    documentation: string;
    parameters: SignatureParameter[];
    active: number | null;
}

interface Callable {
    name: string;
    parameters: string;
    documentation: string;
    /** True when the first parameter is the object itself. */
    isMethod: boolean;
}

export function signature(project: Project, script: Script, position: Position): Signature | null {
    const { document } = script;
    const { source } = document;
    const offset = document.offsetAt(position);
    const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
    const from = Math.min(document.chunks[document.chunkIndexAt(offset)]?.start ?? 0, lineStart);
    const { brackets, isComment } = scanOpen(source, from, offset);
    if (isComment) return null;

    for (const bracket of [...brackets].reverse()) {
        if (source[bracket.offset] !== "(") continue;
        const rawBefore = source.slice(source.lastIndexOf("\n", bracket.offset - 1) + 1, bracket.offset);
        const before = rawBefore.trim();
        const name = /([\p{L}_][\p{L}\p{N}_.]*)$/u.exec(before)?.[1];
        if (!name || /^(?:label|screen|transform|def|class|async def)\s+[\w.]+$/.test(before)) continue;
        const callable = findCallable(project, script, bracket.offset, rawBefore, name);
        if (callable) return callSignature(callable, bracket.argument, bracket.keyword);
    }
    return brackets.length > 0 ? null : statementSignature(project, script, lineStart, offset);
}

/** Returns allowed keyword parameter names at a call site. */
export function parameterNames(project: Project, script: Script, offset: number, before: string, name: string): string[] {
    const callable = findCallable(project, script, offset, before, name);
    if (!callable) return [];
    return splitParameters(callable)
        .filter((parameter) => !/^[*/]/.test(parameter))
        .map((parameter) => /^\w+/.exec(parameter)?.[0] ?? "")
        .filter(Boolean);
}

// Resolves the callee for the call bracket at `offset`.
function findCallable(project: Project, script: Script, offset: number, rawBefore: string, name: string): Callable | null {
    const before = rawBefore.trim();
    const statement = /^(call|call screen|show screen|use)\s+[\w.]+$/.exec(before)?.[1];
    if (statement) return declared(project, `${statement === "call" ? "label" : "screen"}:${name}`, name);

    const path = name.replace(/^(?:renpy\.)?store\./, "");
    const trailingSpace = /\s*$/.exec(rawBefore)?.[0].length ?? 0;
    const raw = nameKeyAt(project, script, offset - trailingSpace) ?? `store:${path}`;
    const own = declared(project, raw, name);
    if (own) return own;
    const entry = engineEntry(path);
    return entry?.signature.startsWith("(")
        ? { name, parameters: entry.signature, documentation: toMarkdown(entry.documentation), isMethod: false }
        : null;
}

// The key of the name that ends at an offset.
function nameKeyAt(project: Project, script: Script, offset: number): string | null {
    const { document } = script;
    const resolved = project.resolve(script.path, document.positionAt(offset));
    const found = resolved.find(({ found: { chunk, occurrence } }) => {
        return chunk.start + occurrence.end === offset && /^(?:store|local|member|super|result):/.test(occurrence.key);
    });
    return found?.found.occurrence.key ?? null;
}

function declared(project: Project, raw: string, name: string): Callable | null {
    const key = project.canonical(raw);
    for (const found of project.lookup(key)) {
        const documentation = documentationOf(found);
        if (found.occurrence.kind === "class") {
            const [value] = project.classesOf(key);
            const [initializer] = value ? project.lookup(project.membersOf(value.path).get("__init__") ?? "") : [];
            if (!initializer) return null;
            return { name, parameters: parametersOf(initializer), documentation: documentation || documentationOf(initializer), isMethod: true };
        }
        const parameters = parametersOf(found);
        if (parameters) return { name, parameters, documentation, isMethod: key.startsWith("member:") && isBound(project, raw, found) };
    }
    return null;
}

// True for bound method calls.
function isBound(project: Project, raw: string, method: Found): boolean {
    const decorators = decoratorsOf(method);
    if (decorators.includes("staticmethod")) return false;
    const [owner] = project.classesOf(raw.slice(0, raw.lastIndexOf(".")));
    return /^(?:super|member|result):/.test(raw) || decorators.includes("classmethod") || owner?.isInstance !== false;
}

function splitParameters({ parameters, isMethod }: Callable): string[] {
    const { args } = splitCallArguments(parameters, 0);
    return isMethod ? args.slice(1) : args;
}

function callSignature(callable: Callable, argument: number, keyword: string | null): Signature {
    const parts = splitParameters(callable);
    const documentation = new Map(
        [...callable.documentation.matchAll(/^`([\w`, ]+)` *\n([^]*?)(?=\n\s*\n|(?![^]))/gm)].flatMap(([, names, text]) =>
            names.split(/`?, `?/).map((name) => [name, text.trim()] as const)
        )
    );
    let label = `${callable.name}(`;
    const parameters = parts.map((text, index) => {
        if (index > 0) label += ", ";
        const start = label.length;
        label += text;
        return { start, end: label.length, documentation: documentation.get(/\w+/.exec(text)?.[0] ?? "") ?? "" };
    });
    label += ")";

    const names = parts.map((text) => /^\w+/.exec(text)?.[0] ?? null);
    let active: number;
    if (keyword) {
        active = names.indexOf(keyword);
        if (active < 0) active = parts.findIndex((text) => text.startsWith("**"));
    } else {
        const starIndex = parts.indexOf("*");
        const positionalParts = starIndex >= 0 ? parts.slice(0, starIndex) : parts;
        const positional = positionalParts.flatMap((text, index) => (text === "/" || text.startsWith("**") ? [] : [index]));
        const rest = positionalParts.findIndex((text) => /^\*\w/.test(text));
        active = positional[argument] ?? -1;
        if (rest >= 0 && (active > rest || active < 0)) active = rest;
    }
    return { label, documentation: callable.documentation, parameters, active: active < 0 ? null : active };
}

// Builds signature help for a custom registered statement.
function statementSignature(project: Project, script: Script, lineStart: number, offset: number): Signature | null {
    const { source } = script.document;
    const words = splitWords(source, lineStart, offset);
    if (words[words.length - 1]?.end === offset) words.pop();
    const slot = statementSlot(project, words);
    if (!slot || !project.registry.statement(slot.name)?.syntax) return null;

    const { name, syntax, awaiting, positional } = slot;
    let label = name;
    const parameters = [...syntax.positional, ...syntax.keywords].map((entry, index) => {
        const isKeyword = index >= syntax.positional.length;
        const type = entry.type && entry.type !== "flag" ? entry.type : "";
        const start = label.length + 1;
        label += isKeyword ? ` ${entry.name}${takesValue(entry) ? ` ${type || "value"}` : ""}` : ` ${entry.name}${type ? `: ${type}` : ""}`;
        return { start, end: label.length, documentation: entry.documentation };
    });
    if (parameters.length === 0) return null;
    const keyword = awaiting ? syntax.keywords.indexOf(awaiting) + syntax.positional.length : null;
    return { label, documentation: syntax.summary, parameters, active: keyword ?? (positional < syntax.positional.length ? positional : null) };
}
