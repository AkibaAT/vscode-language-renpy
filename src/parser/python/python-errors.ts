import { Span } from "../ast";

import { PythonError, Token, tokenize, TokenKind } from "./tokenizer";

/** `hide` runs code in a function of its own. */
export type PythonMode = "eval" | "exec" | "hide";

/** Python checker version settings for a Ren'Py release. */
export interface PythonRules {
    minor: 9 | 12;
    /** True if Ren'Py applies Python 2 `raise`/backtick compatibility rewrites. */
    rewritesRaise: boolean;
}

/** The first release with Python 3.12, instead of 3.9. */
export const PYTHON_312 = "8.4.0";

/** Returns Python rules for the given Ren'Py version (defaults to latest). */
export function pythonRules(version: { isBefore(release: string): boolean } | null): PythonRules {
    return { minor: version?.isBefore(PYTHON_312) ? 9 : 12, rewritesRaise: !version?.isBefore("8.1.0") };
}

const COMPOUND_HEADERS = new Set(["if", "elif", "else", "for", "while", "def", "class", "try", "except", "finally", "with"]);
const CONDITION_HEADERS = new Set(["if", "elif", "while"]);
const SOFT_STATEMENTS = new Set(["match", "case", "type", "print"]);
const VALUE_KINDS = new Set([TokenKind.Name, TokenKind.Number, TokenKind.String]);

/**
 * Lightweight token-level Python syntax fallback used when no SDK Python worker
 * is available (no SDK configured, untrusted workspace, or worker unavailable).
 */
export function findPythonErrors(source: string, span: Span, mode: PythonMode, rules?: PythonRules): PythonError[] {
    const isEval = mode === "eval";
    const allowBacktick = rules?.rewritesRaise ?? true;
    const tokens = tokenize(source, span, isEval, false, allowBacktick);
    const errors: PythonError[] = [];
    const seenStarts = new Set<number>();
    const add = (message: string, place: Span) => {
        if (seenStarts.has(place.start)) return;
        seenStarts.add(place.start);
        errors.push(new PythonError(message, place));
    };

    for (const token of tokens) {
        if (token.kind === TokenKind.Error) {
            add(token.text, { start: token.start, end: token.end });
        }
    }
    if (errors.length > 0) return errors;

    // Split into logical lines and run fast, low-false-positive structural checks.
    const lines: Token[][] = [];
    let current: Token[] = [];
    for (const token of tokens) {
        if (token.kind === TokenKind.Indent || token.kind === TokenKind.Dedent) continue;
        if (token.kind === TokenKind.Newline || token.kind === TokenKind.End) {
            if (current.length > 0) lines.push(current);
            current = [];
            continue;
        }
        current.push(token);
    }

    for (const line of lines) {
        checkLine(line, isEval, add);
    }
    return errors;
}

function checkLine(line: Token[], isEval: boolean, add: (message: string, place: Span) => void): void {
    const first = line[0];
    if (!first) return;
    const isAsyncHeader =
        first.kind === TokenKind.Keyword &&
        first.text === "async" &&
        (line[1]?.text === "def" || line[1]?.text === "for" || line[1]?.text === "with");
    const header = isAsyncHeader ? line[1] : first;
    const isCompound = header.kind === TokenKind.Keyword && COMPOUND_HEADERS.has(header.text);
    const isCondition = header.kind === TokenKind.Keyword && CONDITION_HEADERS.has(header.text);
    const isSoft = first.kind === TokenKind.Name && SOFT_STATEMENTS.has(first.text);

    // Check top-level `=` in eval mode or inside `if`/`elif`/`while` condition headers.
    let depth = 0;
    let hasTopColon = false;
    let inLambdaParams = false;
    let openBacktick: Token | null = null;
    for (let i = 0; i < line.length; i++) {
        const token = line[i];
        if (depth === 0 && token.kind === TokenKind.Keyword && token.text === "lambda") {
            inLambdaParams = true;
        } else if (token.kind === TokenKind.Operator) {
            if ("([{".includes(token.text)) {
                depth++;
            } else if (")]}".includes(token.text)) {
                depth = Math.max(0, depth - 1);
            } else if (token.text === "`") {
                openBacktick = openBacktick ? null : token;
            } else if (depth === 0 && token.text === ":") {
                if (inLambdaParams) inLambdaParams = false;
                else hasTopColon = true;
            } else if (depth === 0 && !inLambdaParams && token.text === "=" && (isEval || (isCondition && !hasTopColon))) {
                add("An '=' is not allowed here. Use '==' to compare.", { start: token.start, end: token.end });
                return;
            }
        }

        // Catch adjacent value tokens without an operator or comma (e.g. `f(1 2)` or `a = b c`).
        const prev = i > 0 ? line[i - 1] : null;
        if (prev && isAdjacentValueError(prev, token, i, line, isSoft)) {
            add("Invalid Python syntax.", { start: token.start, end: token.end });
            return;
        }
    }

    if (openBacktick) {
        add("This '`' is never closed.", { start: openBacktick.start, end: openBacktick.end });
        return;
    }

    if (!isEval && isCompound && !hasTopColon) {
        const last = line[line.length - 1];
        add(`This '${header.text}' needs a ':' at the end of its line.`, { start: last.end, end: last.end });
    }
}

function isAdjacentValueError(prev: Token, curr: Token, index: number, line: Token[], isSoft: boolean): boolean {
    if (!VALUE_KINDS.has(prev.kind) || !VALUE_KINDS.has(curr.kind)) return false;
    // Adjacent string literals concatenate in Python (`"a" "b"`).
    if (prev.kind === TokenKind.String && curr.kind === TokenKind.String) return false;
    // Soft-keyword statements (`match x:`, `case 1:`, `type T = ...`, `print x`) start with Name + value.
    if (isSoft && index === 1) return false;
    // `case Point(x) if cond:` or `case x as y:` inside match blocks.
    if (line[0]?.text === "case" && (curr.text === "as" || curr.text === "if")) return false;
    return true;
}
