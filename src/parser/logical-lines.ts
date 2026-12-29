import { Issue } from "./ast";
import { Char, escapedNewline, isQuote } from "./characters";

/** A statement line, joined across brackets, strings and backslashes. */
export interface LogicalLine {
    start: number;
    end: number;
    indent: number;
    children: LogicalLine[];
    /** True for trailing Python sections in `_ren.py` files that have no explicit block header. */
    isPythonBlock?: boolean;
}

export interface ScanResult {
    lines: LogicalLine[];
    issues: Issue[];
    /** False when a string or bracket was still open at the end. */
    closed: boolean;
}

const STATEMENT_START =
    /(?:label|define|default|screen|image|transform|init|style|translate|python|menu|jump|call|show|hide|scene|return|play|stop|queue|window|pause|if|elif|else|while|\$)(?=[ :\r\n]|$)/y;

const CLOSERS: Record<number, number> = {
    [Char.CloseParen]: Char.OpenParen,
    [Char.CloseBracket]: Char.OpenBracket,
    [Char.CloseBrace]: Char.OpenBrace,
};

/**
 * Splits a range that starts at a physical line into logical lines.
 *
 * With `recover`, an unclosed string or bracket ends early instead of
 * swallowing the statements after it.
 */
export function scanLogicalLines(source: string, from: number, to: number, recover = false): ScanResult {
    const lines: LogicalLine[] = [];
    const issues: Issue[] = [];
    const openers: number[] = [];
    const exhausted = new Set<string>();
    let closed = true;
    let pos = from;

    const report = (start: number, end: number, message: string) => issues.push({ start, end, message, code: "lexical", scanned: true });

    const lineEnd = (at: number): number => {
        const newline = source.indexOf("\n", at);
        const end = newline < 0 || newline > to ? to : newline;
        return end > at && source.charCodeAt(end - 1) === Char.Return ? end - 1 : end;
    };

    // Returns the closing offset for the string at `start`, or -1 if unclosed.
    const stringEnd = (start: number): number => {
        const quote = source.charCodeAt(start);
        const triple = start + 2 < to && source.charCodeAt(start + 1) === quote && source.charCodeAt(start + 2) === quote;
        const key = `${quote}${triple}`;
        if (exhausted.has(key)) return -1;

        let at = start + (triple ? 3 : 1);
        let crossed = false;
        while (at < to) {
            const code = source.charCodeAt(at);
            if (code === Char.Backslash) {
                at += escapedNewline(source, at) || 2;
            } else if (code === quote && (!triple || (source.charCodeAt(at + 1) === quote && source.charCodeAt(at + 2) === quote))) {
                at += triple ? 3 : 1;
                if (at > to) break;
                return recover && crossed && !triple && !canFollowString(source.charCodeAt(at)) ? -1 : at;
            } else {
                if (code === Char.Newline) crossed = true;
                at++;
            }
        }

        exhausted.add(key);
        return -1;
    };

    // True if the next line begins a new statement inside open brackets.
    const nextLineIsStatement = (newline: number, indent: number): boolean => {
        let at = newline + 1;
        let lineStart = at;
        while (at < to) {
            const code = source.charCodeAt(at);
            if (code === Char.Newline) lineStart = at + 1;
            else if (code !== Char.Space && code !== Char.Return) break;
            at++;
        }
        STATEMENT_START.lastIndex = at;
        return at - lineStart <= indent && STATEMENT_START.test(source);
    };

    while (pos < to) {
        const physicalStart = pos;
        let tab = -1;
        while (pos < to) {
            const code = source.charCodeAt(pos);
            if (code === Char.Tab) tab = pos;
            else if (code !== Char.Space && !(code === 0xfeff && pos === 0)) break;
            pos++;
        }
        if (pos >= to) break;

        const first = source.charCodeAt(pos);
        if (first === Char.Newline) {
            pos++;
            continue;
        }
        if (first === Char.Hash || (first === Char.Return && source.charCodeAt(pos + 1) === Char.Newline)) {
            const newline = source.indexOf("\n", pos);
            pos = newline < 0 ? to : newline + 1;
            continue;
        }
        const skipped = escapedNewline(source, pos);
        if (skipped) {
            pos += skipped;
            continue;
        }

        const start = pos;
        const indent = pos - physicalStart - (physicalStart === 0 && source.charCodeAt(0) === 0xfeff ? 1 : 0);
        let end = pos;
        openers.length = 0;

        while (pos < to) {
            const code = source.charCodeAt(pos);

            if (code === Char.Space || code === Char.Return) {
                pos++;
            } else if (code === Char.Newline) {
                if (openers.length === 0) break;
                if (recover && nextLineIsStatement(pos, indent)) {
                    closed = false;
                    break;
                }
                pos++;
            } else if (isQuote(code)) {
                const stop = stringEnd(pos);
                if (stop < 0) {
                    closed = false;
                    const stringStop = lineEnd(pos);
                    report(pos, stringStop, "This string is never closed.");
                    pos = stringStop;
                } else {
                    pos = stop;
                }
                end = pos;
            } else if (code === Char.Hash) {
                pos = lineEnd(pos);
            } else if (code === Char.OpenParen || code === Char.OpenBracket || code === Char.OpenBrace) {
                openers.push(pos);
                end = ++pos;
            } else if (code in CLOSERS) {
                let depth = openers.length - 1;
                while (depth >= 0 && source.charCodeAt(openers[depth]) !== CLOSERS[code]) depth--;
                if (depth !== openers.length - 1 || depth < 0) {
                    report(pos, pos + 1, `This '${source[pos]}' does not match an open bracket.`);
                }
                if (depth >= 0) openers.length = depth;
                end = ++pos;
            } else if (code === Char.Tab) {
                tab = pos++;
            } else {
                const skip = escapedNewline(source, pos);
                pos += skip || 1;
                if (!skip) end = pos;
            }
        }

        if (openers.length > 0) {
            const opener = openers[openers.length - 1];
            report(opener, opener + 1, `This '${source[opener]}' is never closed.`);
            closed = false;
            if (recover && pos >= to) {
                pos = lineEnd(start);
                end = pos;
                while (end > start && source.charCodeAt(end - 1) === Char.Space) end--;
            }
        }
        if (tab >= 0) report(tab, tab + 1, "Tab characters are not allowed in Ren'Py scripts.");

        lines.push({ start, end, indent, children: [] });
        pos++;
    }

    return { lines, issues, closed };
}

function canFollowString(code: number): boolean {
    return (
        Number.isNaN(code) ||
        code === Char.Space ||
        code === Char.Newline ||
        code === Char.Return ||
        code === Char.CloseParen ||
        code === Char.CloseBracket ||
        code === Char.CloseBrace ||
        code === Char.Comma ||
        code === Char.Colon ||
        code === Char.Dot
    );
}

/** Nests lines by indentation and returns the outermost ones. */
export function groupLogicalLines(lines: LogicalLine[], issues: Issue[]): LogicalLine[] {
    const root: LogicalLine[] = [];
    const stack = [{ indent: 0, block: root }];

    for (const line of lines) {
        let top = stack[stack.length - 1];

        if (line.indent > top.indent) {
            const parent = top.block[top.block.length - 1];
            if (parent) {
                top = { indent: line.indent, block: parent.children };
                stack.push(top);
            } else {
                issues.push({
                    start: line.start,
                    end: line.end,
                    message: "Unexpected indentation at start of file.",
                    code: "indentation",
                    scanned: true,
                });
                // Establish the baseline indent so sibling lines are not nested under line 1.
                stack[0].indent = line.indent;
            }
        } else if (line.indent < top.indent) {
            while (stack.length > 1 && stack[stack.length - 1].indent > line.indent) stack.pop();
            top = stack[stack.length - 1];
            if (line.indent < top.indent) {
                issues.push({ start: line.start, end: line.end, message: "Indentation mismatch.", code: "indentation", scanned: true });
                top.indent = line.indent;
            } else if (top.indent < line.indent) {
                issues.push({ start: line.start, end: line.end, message: "Indentation mismatch.", code: "indentation", scanned: true });
                top = { indent: line.indent, block: top.block[top.block.length - 1].children };
                stack.push(top);
            }
        }

        top.block.push(line);
    }

    return root;
}

const RENPY_OPENER = /^\ufeff?"""renpy.*$/gm;
const RENPY_CLOSER = /^[ \t]*"""[ \t]*\r?$/gm;

/** Scans a `_ren.py` file, where script sits in `"""renpy` strings and the trailing Python is the body of its last statement. */
export function scanRenPython(source: string, recover: boolean): ScanResult {
    const lines: LogicalLine[] = [];
    const issues: Issue[] = [];
    let closed = true;

    const nextOpener = (from: number) => {
        RENPY_OPENER.lastIndex = from;
        return RENPY_OPENER.exec(source);
    };

    for (let opener = nextOpener(0); opener;) {
        const scriptStart = opener.index + opener[0].length + 1;
        RENPY_CLOSER.lastIndex = scriptStart;
        const closer = RENPY_CLOSER.exec(source);
        const scriptEnd = closer?.index ?? source.length;
        if (!closer) {
            const end = opener.index + opener[0].length;
            issues.push({ start: opener.index, end, message: 'This """renpy block is never closed.', code: "lexical", scanned: true });
        }

        const script = scanLogicalLines(source, scriptStart, scriptEnd, recover);
        lines.push(...script.lines);
        issues.push(...script.issues);
        closed &&= script.closed;
        if (!closer) break;

        const pythonStart = scriptEnd + closer[0].length;
        opener = nextOpener(pythonStart);
        const last = script.lines[script.lines.length - 1];
        const python = source.slice(pythonStart, opener?.index);
        const body = python.trim();
        if (body) {
            const start = pythonStart + python.indexOf(body);
            if (last && source[last.end - 1] === ":") {
                lines.push({ start, end: start + body.length, indent: last.indent + 4, children: [] });
            } else {
                lines.push({ start, end: start + body.length, indent: 0, children: [], isPythonBlock: true });
            }
        }
    }

    return { lines, issues, closed };
}
