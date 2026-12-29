import { SymbolKind } from "src/analysis/occurrence";
import { Found, Project } from "src/analysis/project";
import { Span, UserStatement } from "src/parser/ast";
import { LayeredImageAttrDef, layeredImageTag, ParsedLayeredImage, parseLayeredImage } from "src/parser/layered-image";
import { findMatchingBracket, tokenize } from "src/parser/python/tokenizer";
import { walk } from "src/parser/walk";
import { IMAGE_EXT_REGEX, QUOTED } from "src/utilities/media-extensions";

const CHARACTER_NAME = new RegExp(`\\bCharacter\\(\\s*(?:name\\s*=\\s*)?(?:__?\\(\\s*)?${QUOTED.source}`);
const CHARACTER_IMAGE = /\bimage\s*=\s*(["'])([\w -]+)\1/;
const RETURN_LABEL = /^_call_/;

/** Strips the kind prefix from a symbol key. */
export function nameOf(key: string): string {
    return key.slice(key.indexOf(":") + 1);
}

/** True for synthetic return-target labels. */
export function isReturnLabel(key: string): boolean {
    return key.startsWith("label:") && RETURN_LABEL.test(nameOf(key));
}

/** The first line of a declaration, without its colon. */
export function headerOf(found: Found): string {
    const { source } = found.script.document;
    const at = found.chunk.start + found.occurrence.start;
    const start = source.lastIndexOf("\n", at - 1) + 1;
    const newline = source.indexOf("\n", at);
    const line = source.slice(start, newline < 0 ? source.length : newline).trim();
    return line.length > 200 ? `${line.slice(0, 200)}...` : line.replace(/:$/, "");
}

/** The docstring under a declaration, or the comment above it. */
export function documentationOf(found: Found): string {
    const { source } = found.script.document;
    const at = found.chunk.start + found.occurrence.start;
    if (found.occurrence.kind === "function" || found.occurrence.kind === "class") {
        const body = /^[^\n]*?(?:\([^]*?\))?[^\n:]*:[^\n]*\n\s*[rRuU]?("""|''')([^]*?)\1/.exec(source.slice(at, at + 5000));
        if (body) return dedent(body[2]);
    }

    const comments: string[] = [];
    let end = source.lastIndexOf("\n", at - 1);
    while (end > 0) {
        const start = source.lastIndexOf("\n", end - 1) + 1;
        const line = source.slice(start, end).trim();
        if (!line.startsWith("#")) break;
        comments.unshift(line.replace(/^#+:? ?/, ""));
        end = start - 1;
    }
    return comments.some((line) => /[#=*-]{5}/.test(line)) ? "" : comments.join("\n").trim();
}

/** Names of the decorators above a declaration. */
export function decoratorsOf(found: Found): string[] {
    const { source } = found.script.document;
    const names: string[] = [];
    let end = source.lastIndexOf("\n", found.chunk.start + found.occurrence.start);
    while (end > 0) {
        const start = source.lastIndexOf("\n", end - 1) + 1;
        const name = /^\s*@\s*([\w.]+)/.exec(source.slice(start, end))?.[1];
        if (!name) break;
        names.push(name);
        end = start - 1;
    }
    return names;
}

/** Returns the parameters after a declared name, including brackets. */
export function parametersOf(found: Found): string {
    const { source } = found.script.document;
    // Prefer AST parameter spans for Ren'Py label/screen/transform declarations.
    let astParams: Span | null = null;
    walk(found.chunk.statements, (node) => {
        if (astParams) return;
        if (
            (node.kind === "label" || node.kind === "screen" || node.kind === "transform") &&
            node.parameters &&
            contains(node, found.occurrence) &&
            node.parameters.start >= found.occurrence.end
        ) {
            astParams = node.parameters;
        }
    });
    if (astParams) {
        const { start, end } = astParams;
        return source.slice(found.chunk.start + start, found.chunk.start + end).replace(/\s+/g, " ");
    }

    // Fall back to the shared Python tokenizer for `def` / `class` headers.
    const start = found.chunk.start + found.occurrence.end;
    const open = /^\s*\(/.exec(source.slice(start, start + 20));
    if (!open) return "";
    const from = start + open[0].length - 1;
    const tokens = tokenize(source, { start: from, end: found.chunk.end }, true, true);
    const close = findMatchingBracket(tokens, 0);
    return close >= 0 ? source.slice(from, tokens[close].end).replace(/\s+/g, " ") : "";
}

/** Slices the value expression of the declaration owning `found`, without bleeding into sibling statements. */
export function valueAfter(found: Found): string {
    const { source } = found.script.document;
    let valueSpan: Span | null = null;
    walk(found.chunk.statements, (node) => {
        if (valueSpan) return;
        if ((node.kind === "define" || node.kind === "default") && node.value && contains(node, found.occurrence)) {
            valueSpan = node.value;
        }
    });
    if (valueSpan) {
        const { start, end } = valueSpan;
        return source.slice(found.chunk.start + start, found.chunk.start + end);
    }
    const at = found.chunk.start + found.occurrence.end;
    const lineEnd = source.indexOf("\n", at);
    return source.slice(at, Math.min(found.chunk.end, lineEnd < 0 ? found.chunk.end : lineEnd, at + 2000));
}

/** Extracts a Character's literal display name, if present. */
export function characterName(found: Found): string | null {
    const name = CHARACTER_NAME.exec(valueAfter(found))?.[2];
    return name && !name.includes("[") ? name.replace(/\{[^}]*\}/g, "").trim() || null : null;
}

export function characterImage(found: Found): string | null {
    return CHARACTER_IMAGE.exec(valueAfter(found))?.[2] ?? null;
}

/** Returns the first known declaration kind for a symbol key, or null. */
export function kindOf(project: Project, key: string): SymbolKind | null {
    for (const { occurrence } of project.lookup(key)) if (occurrence.kind) return occurrence.kind;
    return null;
}

/** The `layeredimage` statements that define an image tag. */
export function layeredImages(project: Project, name: string): { node: UserStatement; block: string; tag: string }[] {
    return project.lookup(`image:${name}`).flatMap(({ script, chunk, occurrence }) => {
        const found: { node: UserStatement; block: string; tag: string }[] = [];
        const chunkSource = script.document.source.slice(chunk.start, chunk.end);
        walk(chunk.statements, (node) => {
            if (node.kind !== "user" || node.name !== "layeredimage" || !node.rawBlock || !contains(node, occurrence)) return;
            const { start, end } = node.rawBlock;
            const lineStart = chunkSource.lastIndexOf("\n", start - 1) + 1;
            const tag = layeredImageTag(chunkSource, node.rest)?.text ?? name;
            found.push({ node, tag, block: chunkSource.slice(lineStart, end) });
        });
        return found;
    });
}

export function contains(outer: Span, inner: Span): boolean {
    return outer.start <= inner.start && inner.end <= outer.end;
}

/** Lists all image names known in the project (optionally omitting auto-discovered image files). */
export function imageNames(project: Project, includeAuto = true): Set<string> {
    const names = new Set(includeAuto ? project.imageNames.keys() : []);
    for (const key of project.allDefinitions.keys()) if (key.startsWith("image:")) names.add(nameOf(key));
    return names;
}

/** Expands `group ... auto` entries in a parsed `layeredimage` using discovered project files. */
export function expandAutoGroups(project: Project, parsed: ParsedLayeredImage): void {
    if (parsed.autoGroups.length === 0) return;
    const imageBase = parsed.tag.replaceAll(" ", "_").toLowerCase();
    // Process in reverse position order so splicing preserves indices of earlier auto groups.
    const ordered = [...parsed.autoGroups].sort((a, b) => b.index - a.index);
    for (const { name: groupName, index } of ordered) {
        const group = parsed.groups.get(groupName);
        if (!group) continue;
        const template = parsed.imageFormat
            ? parsed.imageFormat
                  .replaceAll("{name}", imageBase)
                  .replaceAll("{image}", imageBase)
                  .replaceAll("{group}", groupName.toLowerCase())
                  .replaceAll("{variant}", "")
                  .replace(/\/+/g, "/")
                  .toLowerCase()
            : null;
        const [prefix, rawSuffix = ""] = template ? template.split("{attribute}") : [`${imageBase}_${groupName.toLowerCase()}_`, ""];
        const suffix = rawSuffix.replace(/\.[^/.]+$/, "");
        const hasDir = prefix.includes("/");
        const prefixedDirs = hasDir ? [prefix, ...(prefix.startsWith("images/") ? [] : [`images/${prefix}`])] : [];
        const known = new Set(group.members);
        const added: LayeredImageAttrDef[] = [];
        const candidates: string[] = hasDir
            ? [...project.files.keys()].filter((fileKey) => IMAGE_EXT_REGEX.test(fileKey)).map((fileKey) => fileKey.replace(/\.[^/.]+$/, ""))
            : [...project.imageNames.keys()];
        for (const candidate of candidates) {
            const lower = candidate.toLowerCase();
            const matchedPrefix = hasDir ? (prefixedDirs.find((dir) => lower.startsWith(dir)) ?? null) : lower.startsWith(prefix) ? prefix : null;
            if (matchedPrefix === null) continue;
            let attr = lower.slice(matchedPrefix.length);
            if (suffix) {
                if (!attr.endsWith(suffix)) continue;
                attr = attr.slice(0, -suffix.length);
            }
            if (!attr || !/^\w+$/.test(attr) || known.has(attr)) continue;
            const fullName = group.prefix ? `${group.prefix}_${attr}` : attr;
            if (known.has(fullName)) continue;
            known.add(fullName);
            group.members.push(fullName);
            added.push({
                kind: "attribute",
                name: fullName,
                nameSpan: { start: 0, end: 0 },
                group: groupName,
                isDefault: false,
                isNull: false,
                displayable: null,
                ifAll: [],
                ifAny: [],
                ifNot: [],
            });
        }
        parsed.entries.splice(index, 0, ...added);
    }
}

/** Returns valid attributes following the given image tag and prefix attributes. */
export function imageAttributes(project: Project, tag: string, given: string[]): Set<string> {
    const attributes = new Set<string>();
    for (const name of imageNames(project)) {
        const [first, ...rest] = name.split(" ");
        if (first !== tag || !given.every((attribute) => rest.includes(attribute))) continue;
        rest.forEach((attribute) => attributes.add(attribute));
    }
    for (const { block, tag: imageTag } of layeredImages(project, tag)) {
        const parsed = parseLayeredImage(imageTag, block, { start: 0, end: block.length });
        expandAutoGroups(project, parsed);
        for (const entry of parsed.entries) {
            if (entry.kind === "attribute") attributes.add(entry.name);
        }
    }
    given.forEach((attribute) => attributes.delete(attribute));
    return attributes;
}

function dedent(text: string): string {
    const lines = text.replace(/\t/g, "    ").split("\n");
    const indents = lines
        .slice(1)
        .filter((line) => line.trim())
        .map((line) => line.length - line.trimStart().length);
    const indent = indents.length > 0 ? Math.min(...indents) : 0;
    return [lines[0].trim(), ...lines.slice(1).map((line) => line.slice(indent).trimEnd())].join("\n").trim();
}
