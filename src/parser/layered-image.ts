import { Span } from "./ast";
import { escapedNewline } from "./characters";
import { isAtlProperty } from "./grammar";
import { groupLogicalLines, LogicalLine, scanLogicalLines } from "./logical-lines";

export interface LayeredImageAttrDef {
    kind: "attribute";
    name: string;
    nameSpan: Span;
    group: string | null;
    isDefault: boolean;
    isNull: boolean;
    displayable: string | null;
    ifAll: string[];
    ifAny: string[];
    ifNot: string[];
    x?: number;
    y?: number;
}

export interface LayeredImageAlwaysDef {
    kind: "always";
    displayable: string | null;
    x?: number;
    y?: number;
}

export type LayeredImageEntry = LayeredImageAttrDef | LayeredImageAlwaysDef;

export interface LayeredImageGroup {
    name: string;
    members: string[];
    multiple: boolean;
    prefix: string | null;
    isAuto: boolean;
}

export interface LayeredImageCompatibility {
    whenClauses: Span[];
    atTransforms: Span[];
    imageBlocks: Span[];
    passes: Span[];
    nestedIfs: Span[];
}

export interface ParsedLayeredImage {
    tag: string;
    imageFormat: string | null;
    entries: LayeredImageEntry[];
    groups: Map<string, LayeredImageGroup>;
    autoGroups: { name: string; index: number }[];
    conditions: Span[];
    compatibility: LayeredImageCompatibility;
}

interface RawWord {
    start: number;
    end: number;
    text: string;
}

const LAYERED_IMAGE_HEADER_KEYWORDS = new Set([
    "format_function",
    "attribute_function",
    "image_format",
    "offer_screen",
    "at",
    "always",
    "group",
    "attribute",
    "if_all",
    "if_any",
    "if_not",
]);

const ATTRIBUTE_VALUE_KEYWORDS = new Set([
    "at",
    "pos",
    "xoffset",
    "yoffset",
    "xpos",
    "ypos",
    "offset",
    "align",
    "xalign",
    "yalign",
    "anchor",
    "xanchor",
    "yanchor",
    "variant",
    "prefix",
    "when",
]);

const QUOTE = /"""|'''|```|["'`]/y;
// Ren'Py treats integer coordinates as absolute pixels and floats as relative fractions of container size.
const POS_TUPLE = /^\s*pos\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/;
const POS_TUPLE_VALUE = /^\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)$/;
const INT_VALUE = /^-?\d+$/;
const XPOS_LINE = /^\s*xpos\s+(-?\d+)\s*$/;
const YPOS_LINE = /^\s*ypos\s+(-?\d+)\s*$/;
const QUOTED_LITERAL = /(["'])((?:\\.|(?!\1)[^\\\r\n])*)\1/;
const LIST_ATTR_LITERAL = /["']([\p{L}\p{N}_-]+)["']/gu;

/** Splits a statement at spaces outside brackets and strings. */
export function scanWords(source: string, from: number, to: number): RawWord[] {
    const words: RawWord[] = [];
    let start = -1;
    let depth = 0;
    let at = from;
    const finish = (end: number) => {
        if (start >= 0) words.push({ start, end, text: source.slice(start, end) });
        start = -1;
    };
    while (at < to) {
        const char = source[at];
        const escaped = escapedNewline(source, at);
        if (depth === 0 && (escaped > 0 || /\s/.test(char))) {
            finish(at);
            at += escaped || 1;
            continue;
        }
        if (char === "#" && depth === 0) break;
        if (start < 0) start = at;
        QUOTE.lastIndex = at;
        const quote = QUOTE.exec(source)?.[0];
        if (quote) {
            at += quote.length;
            while (at < to && !source.startsWith(quote, at)) at += source[at] === "\\" ? escapedNewline(source, at) || 2 : 1;
            at = Math.min(to, at + quote.length);
            continue;
        }
        if ("([{".includes(char)) depth++;
        else if (")]}".includes(char)) depth = Math.max(0, depth - 1);
        at++;
    }
    finish(Math.min(at, to));
    return words;
}

/** Extracts the image tag name and span from a `layeredimage` statement's `rest` span. */
export function layeredImageTag(source: string, rest: Span): { text: string; tokens: string[]; start: number; end: number } | null {
    let end = rest.end;
    while (end > rest.start && (source[end - 1] === ":" || /\s/.test(source[end - 1]))) end--;
    const words = scanWords(source, rest.start, end);
    const tokens: RawWord[] = [];
    for (const word of words) {
        if (LAYERED_IMAGE_HEADER_KEYWORDS.has(word.text) || !/^[\p{L}\p{N}_-]+$/u.test(word.text)) break;
        tokens.push(word);
    }
    if (tokens.length === 0) return null;
    const texts = tokens.map(({ text }) => text);
    return {
        text: texts.join(" "),
        tokens: texts,
        start: tokens[0].start,
        end: tokens[tokens.length - 1].end,
    };
}

/** Parses a `layeredimage` raw block once for preview, indexing, completion, and compatibility checks. */
export function parseLayeredImage(tag: string, source: string, block: Span): ParsedLayeredImage {
    let imageFormat: string | null = null;
    const entries: LayeredImageEntry[] = [];
    const groups = new Map<string, LayeredImageGroup>();
    const autoGroups: { name: string; index: number }[] = [];
    const conditions: Span[] = [];
    const compatibility: LayeredImageCompatibility = {
        whenClauses: [],
        atTransforms: [],
        imageBlocks: [],
        passes: [],
        nestedIfs: [],
    };

    const lineStart = source.lastIndexOf("\n", block.start - 1) + 1;
    const scanStart = source.slice(lineStart, block.start).trim() === "" ? lineStart : block.start;
    const tree = groupLogicalLines(scanLogicalLines(source, scanStart, block.end, true).lines, []);

    const recordWhen = (words: RawWord[]) => {
        const when = words.find((word) => word.text === "when");
        if (when) compatibility.whenClauses.push({ start: when.start, end: when.end });
    };

    const visitEntryChildren = (entry: LayeredImageEntry, children: LogicalLine[]) => {
        for (const child of children) {
            const words = scanWords(source, child.start, child.end);
            if (words.length === 0) continue;
            const [first] = words;

            const atTransform = findAtTransform(words, 0);
            if (atTransform) {
                compatibility.atTransforms.push(atTransform);
                continue;
            }
            const imageBlock = findImageBlock(words, 0);
            if (imageBlock) {
                compatibility.imageBlocks.push(imageBlock);
                continue;
            }
            if (words.length === 1 && first.text === "pass") {
                compatibility.passes.push({ start: first.start, end: first.end });
                continue;
            }
            if (first.text === "when") compatibility.whenClauses.push({ start: first.start, end: first.end });

            const trimmed = source.slice(child.start, child.end).trim();
            const posMatch = POS_TUPLE.exec(trimmed);
            if (posMatch) {
                if (INT_VALUE.test(posMatch[1])) entry.x = Number(posMatch[1]);
                if (INT_VALUE.test(posMatch[2])) entry.y = Number(posMatch[2]);
                continue;
            }
            const xposMatch = XPOS_LINE.exec(trimmed);
            if (xposMatch) {
                entry.x = Number(xposMatch[1]);
                continue;
            }
            const yposMatch = YPOS_LINE.exec(trimmed);
            if (yposMatch) {
                entry.y = Number(yposMatch[1]);
                continue;
            }
            if (entry.displayable === null) {
                const qMatch = QUOTED_LITERAL.exec(trimmed);
                if (qMatch) entry.displayable = qMatch[0];
                else if (/^[A-Z]\w*\s*\(/.test(trimmed)) entry.displayable = trimmed;
            }
        }
    };

    const visit = (lines: LogicalLine[], activeGroup: LayeredImageGroup | undefined, inCondition: boolean) => {
        for (const line of lines) {
            const words = scanWords(source, line.start, line.end);
            if (words.length === 0) continue;
            const [first, second, ...rest] = words;

            const atTransform = findAtTransform(words, 0);
            if (atTransform && first.text === "at") {
                compatibility.atTransforms.push(atTransform);
                continue;
            }
            const imageBlock = findImageBlock(words, 0);
            if (imageBlock && (first.text === "image:" || first.text === "image")) {
                compatibility.imageBlocks.push(imageBlock);
                continue;
            }
            if (words.length === 1 && first.text === "pass") {
                compatibility.passes.push({ start: first.start, end: first.end });
                continue;
            }

            if (first.text === "if" || first.text === "elif" || first.text === "else" || first.text === "else:") {
                if (first.text === "if" && inCondition) compatibility.nestedIfs.push({ start: first.start, end: first.end });
                if ((first.text === "if" || first.text === "elif") && words.length > 1) {
                    const condStart = words[1].start;
                    let condEnd = words[words.length - 1].end;
                    if (source[condEnd - 1] === ":") condEnd--;
                    if (condEnd > condStart) conditions.push({ start: condStart, end: condEnd });
                }
                visit(line.children, activeGroup, true);
                continue;
            }

            if (!activeGroup && first.text === "image_format" && second) {
                const match = QUOTED_LITERAL.exec(second.text);
                if (match) imageFormat = match[2];
                continue;
            }

            if (first.text === "always" || first.text === "always:") {
                const tail = words.slice(1);
                const inlineAt = findAtTransform(tail, 0);
                const inlineImage = findImageBlock(tail, 0);
                if (inlineAt) compatibility.atTransforms.push(inlineAt);
                if (inlineImage) compatibility.imageBlocks.push(inlineImage);
                const parsedRest = parseClauseWords(stripTrailingColon(tail));
                if (parsedRest.whenClause) compatibility.whenClauses.push(parsedRest.whenClause);
                const entry: LayeredImageAlwaysDef = { kind: "always", displayable: parsedRest.displayable };
                if (parsedRest.x !== undefined) entry.x = parsedRest.x;
                if (parsedRest.y !== undefined) entry.y = parsedRest.y;
                entries.push(entry);
                if (!inlineAt && !inlineImage) visitEntryChildren(entry, line.children);
                continue;
            }

            if (first.text === "group" && second) {
                const hasColon = words[words.length - 1].text.endsWith(":");
                const rawName = second.text.replace(/:$/, "");
                const tailWords = stripTrailingColon(rest);
                recordWhen(tailWords);
                const isAuto = tailWords.some(({ text }) => text === "auto");
                const multiple = tailWords.some(({ text }) => text === "multiple");
                let prefix: string | null = null;
                const prefixIndex = tailWords.findIndex(({ text }) => text === "prefix");
                if (prefixIndex >= 0 && tailWords[prefixIndex + 1]) {
                    prefix = tailWords[prefixIndex + 1].text.replace(/^["']|["']$/g, "");
                }
                if (/^[\p{L}\p{N}_]+$/u.test(rawName) && (hasColon || isAuto)) {
                    let group = groups.get(rawName);
                    if (!group) {
                        group = { name: rawName, members: [], multiple, prefix, isAuto };
                        groups.set(rawName, group);
                    } else {
                        if (multiple) group.multiple = true;
                        if (prefix) group.prefix = prefix;
                        if (isAuto) group.isAuto = true;
                    }
                    if (isAuto && !autoGroups.some((g) => g.name === rawName)) autoGroups.push({ name: rawName, index: entries.length });
                    if (hasColon) visit(line.children, group, inCondition);
                }
                continue;
            }

            if (first.text === "attribute" && second) {
                const rawName = second.text.replace(/:$/, "");
                const nameSpan = { start: second.start, end: second.start + rawName.length };
                const inlineAt = findAtTransform(rest, 0);
                const inlineImage = findImageBlock(rest, 0);
                if (inlineAt) compatibility.atTransforms.push(inlineAt);
                if (inlineImage) compatibility.imageBlocks.push(inlineImage);
                const tailWords = stripTrailingColon(rest);
                const parsedRest = parseClauseWords(tailWords);
                if (parsedRest.whenClause) compatibility.whenClauses.push(parsedRest.whenClause);
                const fullName = activeGroup?.prefix ? `${activeGroup.prefix}_${rawName}` : rawName;
                const groupName = activeGroup?.name ?? null;
                if (activeGroup && !activeGroup.members.includes(fullName)) activeGroup.members.push(fullName);
                const entry: LayeredImageAttrDef = {
                    kind: "attribute",
                    name: fullName,
                    nameSpan,
                    group: groupName,
                    isDefault: parsedRest.isDefault,
                    isNull: parsedRest.isNull,
                    displayable: parsedRest.displayable,
                    ifAll: parsedRest.ifAll,
                    ifAny: parsedRest.ifAny,
                    ifNot: parsedRest.ifNot,
                };
                if (parsedRest.x !== undefined) entry.x = parsedRest.x;
                if (parsedRest.y !== undefined) entry.y = parsedRest.y;
                entries.push(entry);
                if (!inlineAt && !inlineImage) visitEntryChildren(entry, line.children);
            }
        }
    };

    visit(tree, undefined, false);
    return { tag, imageFormat, entries, groups, autoGroups, conditions, compatibility };
}

function findAtTransform(words: RawWord[], from: number): Span | null {
    for (let i = from; i < words.length; i++) {
        if (words[i].text !== "at") continue;
        const next = words[i + 1];
        if (next?.text === "transform:" || (next?.text === "transform" && words[i + 2]?.text === ":")) {
            return { start: words[i].start, end: next.end };
        }
    }
    return null;
}

function findImageBlock(words: RawWord[], from: number): Span | null {
    for (let i = from; i < words.length; i++) {
        if (words[i].text === "image:" || (words[i].text === "image" && words[i + 1]?.text === ":")) {
            return { start: words[i].start, end: words[i].end };
        }
    }
    return null;
}

function stripTrailingColon(words: RawWord[]): RawWord[] {
    if (words.length === 0) return words;
    const copy = words.map((word) => ({ ...word }));
    const last = copy[copy.length - 1];
    if (last.text.endsWith(":")) {
        last.text = last.text.slice(0, -1);
        last.end--;
        if (!last.text) copy.pop();
    }
    return copy;
}

function parseClauseWords(words: RawWord[]): {
    isDefault: boolean;
    isNull: boolean;
    displayable: string | null;
    ifAll: string[];
    ifAny: string[];
    ifNot: string[];
    whenClause: Span | null;
    x?: number;
    y?: number;
} {
    let isDefault = false;
    let isNull = false;
    let displayable: string | null = null;
    const ifAll: string[] = [];
    const ifAny: string[] = [];
    const ifNot: string[] = [];
    let whenClause: Span | null = null;
    let x: number | undefined;
    let y: number | undefined;

    for (let i = 0; i < words.length; i++) {
        const w = words[i].text;
        if (w === "default") {
            isDefault = true;
        } else if (w === "null") {
            isNull = true;
        } else if (w === "image" && i === words.length - 1) {
            break;
        } else if (w === "if_all" || w === "if_any" || w === "if_not") {
            const target = w === "if_all" ? ifAll : w === "if_any" ? ifAny : ifNot;
            const next = words[i + 1]?.text;
            if (!next) continue;
            i++;
            if (next.startsWith("[")) {
                for (const m of next.matchAll(LIST_ATTR_LITERAL)) target.push(m[1]);
            } else {
                const unquoted = next.replace(/^["']|["']$/g, "");
                if (unquoted) target.push(unquoted);
            }
        } else if (ATTRIBUTE_VALUE_KEYWORDS.has(w) || isAtlProperty(w)) {
            if (w === "when" && !whenClause) whenClause = { start: words[i].start, end: words[i].end };
            const next = words[i + 1]?.text;
            if (w === "pos" && next) {
                const match = POS_TUPLE_VALUE.exec(next);
                if (match) {
                    if (INT_VALUE.test(match[1])) x = Number(match[1]);
                    if (INT_VALUE.test(match[2])) y = Number(match[2]);
                }
            } else if (w === "xpos" && next && INT_VALUE.test(next)) {
                x = Number(next);
            } else if (w === "ypos" && next && INT_VALUE.test(next)) {
                y = Number(next);
            }
            // Skip clause argument (and comma-separated transform lists after `at`).
            i++;
            if (w === "at") {
                while (words[i]?.text.endsWith(",") && i + 1 < words.length) i++;
            }
        } else if (!displayable) {
            if (w.startsWith('"') || w.startsWith("'") || /^[a-z_][\w.]*(?:\([\s\S]*\))?$/i.test(w)) displayable = w;
        }
    }

    const result: {
        isDefault: boolean;
        isNull: boolean;
        displayable: string | null;
        ifAll: string[];
        ifAny: string[];
        ifNot: string[];
        whenClause: Span | null;
        x?: number;
        y?: number;
    } = { isDefault, isNull, displayable, ifAll, ifAny, ifNot, whenClause };
    if (x !== undefined) result.x = x;
    if (y !== undefined) result.y = y;
    return result;
}
