import { escapedNewline } from "src/parser/characters";
import { scanWords } from "src/parser/layered-image";

/** An open bracket and the arguments written so far. */
interface OpenBracket {
    offset: number;
    argument: number;
    /** Set after `NAME=`. */
    keyword: string | null;
}

export interface OpenString {
    /** Content start offset after the opening quote. */
    start: number;
    quote: string;
    prefix: string;
}

interface ScanState {
    brackets: OpenBracket[];
    string: OpenString | null;
    isComment: boolean;
}

const QUOTE = /"""|'''|```|["'`]/y;

/** Returns the open bracket and string state at `to` relative to statement start. */
export function scanOpen(source: string, from: number, to: number): ScanState {
    const state: ScanState = { brackets: [], string: null, isComment: false };
    let at = from;
    while (at < to) {
        const char = source[at];
        if (state.isComment) {
            if (char === "\n") state.isComment = false;
            at++;
        } else if (state.string) {
            if (char === "\\") {
                at += escapedNewline(source, at) || 2;
            } else if (source.startsWith(state.string.quote, at)) {
                at += state.string.quote.length;
                if (at <= to) state.string = null;
            } else {
                at++;
            }
        } else if (char === "#") {
            state.isComment = true;
            at++;
        } else {
            QUOTE.lastIndex = at;
            const quote = QUOTE.exec(source)?.[0];
            if (quote) {
                const prefix = /(?<![\w])[a-zA-Z]{0,2}$/.exec(source.slice(Math.max(from, at - 3), at))?.[0] ?? "";
                state.string = { start: at + quote.length, quote, prefix: prefix.toLowerCase() };
                at += quote.length;
                continue;
            }
            if ("([{".includes(char)) state.brackets.push({ offset: at, argument: 0, keyword: null });
            else if (")]}".includes(char)) state.brackets.pop();
            const open = state.brackets[state.brackets.length - 1];
            if (open && char === ",") {
                open.argument++;
                open.keyword = null;
            } else if (open && char === "=" && source[at + 1] !== "=" && !"=!<>:".includes(source[at - 1])) {
                open.keyword = /(\w+)\s*$/.exec(source.slice(open.offset + 1, at))?.[1] ?? null;
            }
            at++;
        }
    }
    return state;
}

/** Returns enclosing block header lines, innermost first. */
export function enclosingHeaders(source: string, lineStart: number, indent: number): string[] {
    const headers: string[] = [];
    let limit = indent;
    let end = lineStart - 1;
    while (end > 0 && limit > 0) {
        const start = source.lastIndexOf("\n", end - 1) + 1;
        const line = source.slice(start, end);
        const text = line.trimStart();
        const width = line.length - text.length;
        if (text.trim() && !text.startsWith("#") && width < limit) {
            headers.push(text.trimEnd());
            limit = width;
        }
        end = start - 1;
    }
    return headers;
}

type Language = "script" | "python" | "screen" | "atl" | "style" | "other";

const PYTHON = /^(?:(?:init\b[^"']*\s|translate\s+\S+\s+)?python\b|(?:async\s+)?def\s|class\s)/;
const ATL_HEADER = /^(?:transform|image|camera|show|scene|at transform|on\s|parallel|block|choice|contains)\b/;
const SCRIPT_HEADER = /^(?:label|menu|init|while|translate)\b|^(["']).*\1.*:$/;

/** Determines the active sub-language for the enclosing block headers. */
export function blockLanguage(headers: string[]): Language {
    if (headers.some((header) => PYTHON.test(header))) return "python";
    const isInScreen = headers.some((header) => /^screen\b/.test(header));
    for (const header of headers) {
        if (/^at transform\b/.test(header)) return "atl";
        if (/^screen\b/.test(header)) return "screen";
        if (/^style\b/.test(header)) return "style";
        if (/^(?:layeredimage|testcase|testsuite)\b/.test(header)) return "other";
        if (isInScreen) continue;
        if (ATL_HEADER.test(header)) return "atl";
        if (SCRIPT_HEADER.test(header)) return "script";
    }
    return "script";
}

export interface Word {
    start: number;
    end: number;
    text: string;
}

/** Splits a statement at spaces outside brackets and strings. */
export function splitWords(source: string, from: number, to: number): Word[] {
    return scanWords(source, from, to);
}

/** Returns true if `offset` lies inside a `#` comment on the line starting at `lineStart`. */
export function isCommentedAt(source: string, lineStart: number, offset: number): boolean {
    return scanOpen(source, lineStart, offset).isComment;
}

/** Replaces `#` comments outside string literals (including triple-quoted strings) with spaces, preserving offsets and newlines. */
export function maskComments(source: string): string {
    const parts: string[] = [];
    let chunkStart = 0;
    let quote = "";
    let at = 0;
    while (at < source.length) {
        const char = source[at];
        if (quote) {
            if (char === "\\") {
                at += escapedNewline(source, at) || 2;
            } else if (source.startsWith(quote, at)) {
                at += quote.length;
                quote = "";
            } else {
                at++;
            }
        } else if (char === "#") {
            parts.push(source.slice(chunkStart, at));
            const newline = source.indexOf("\n", at);
            const end = newline < 0 ? source.length : newline;
            const commentEnd = end > at && source[end - 1] === "\r" ? end - 1 : end;
            parts.push(" ".repeat(commentEnd - at));
            chunkStart = commentEnd;
            at = commentEnd;
        } else {
            QUOTE.lastIndex = at;
            const opened = QUOTE.exec(source)?.[0];
            if (opened) {
                quote = opened;
                at += opened.length;
            } else {
                at++;
            }
        }
    }
    return chunkStart === 0 ? source : `${parts.join("")}${source.slice(chunkStart)}`;
}
