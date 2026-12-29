import { Span } from "../ast";
import { Char, isDigit, isWordStart } from "../characters";

import { PYTHON_KEYWORDS } from "./constants";

export const enum TokenKind {
    Name,
    Keyword,
    Number,
    String,
    Operator,
    Newline,
    Indent,
    Dedent,
    End,
    /** Its text is the message. */
    Error,
}

export interface Token extends Span {
    kind: TokenKind;
    text: string;
    /** Set for strings. */
    literal?: Literal;
}

export interface Literal {
    isBytes: boolean;
    isFormatted: boolean;
    /** The code in each `{replacement field}`. */
    fields: Token[][];
}

export class PythonError extends Error {
    constructor(
        message: string,
        readonly span: Span
    ) {
        super(message);
    }
}

const NAME = /[\p{XID_Start}_]\p{XID_Continue}*/uy;
const STRING = /(?:[bB][rR]?|[rR][bBfF]?|[fF][rR]?|[uU])?("""|'''|"|')/y;
const DIGITS = "\\d(?:_?\\d)*";
const NUMBER = new RegExp(
    `0[xX](?:_?[\\da-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|(?:(?:${DIGITS})?\\.${DIGITS}|${DIGITS}\\.?)(?:[eE][+-]?${DIGITS})?[jJ]?`,
    "y"
);
const LEADING_ZERO = /^0[\d_]*[1-9][\d_]*$/;
const OLD_OCTAL = /^0(?:_?[0-7])+$/;
// Characters allowed immediately after a numeric literal in Python 3.12+.
const AFTER_NUMBER = /(?:and|else|for|i[fns]|not|or)(?!\p{XID_Continue})|[^\p{XID_Continue}]|$/uy;
const OPERATOR = /\*\*=|\/\/=|>>=|<<=|\.\.\.|[-+*/%&|^@=!<>:]=|->|<>|\*\*|\/\/|<<|>>|[-+*/%&|^~@=<>()[\]{},:.;]/y;
const ESCAPE = /\\(?:x([\da-fA-F]{2})?|u([\da-fA-F]{4})?|U([\da-fA-F]{8})?|N(\{[^{}]+\})?|\r\n|[^])/y;
const CLOSING: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const NEVER_CLOSED = "This string is never closed.";

/** Tokenizes Python source following CPython rules, preserving lexical errors as tokens. */
export function tokenize(source: string, span: Span, isExpression: boolean, tolerant = false, allowBacktick = false): Token[] {
    return new Tokenizer(source.slice(0, span.end), span.start, tolerant, allowBacktick).run(isExpression);
}

/** Returns the contents of a Python string token without its prefix or quotes. */
export function stringContents(source: string, token: Span): Span & { prefix: string } {
    STRING.lastIndex = token.start;
    const match = STRING.exec(source);
    if (!match) return { ...token, prefix: "" };
    const start = token.start + match[0].length;
    const isClosed = token.end - match[1].length >= start && source.startsWith(match[1], token.end - match[1].length);
    return {
        start,
        end: isClosed ? token.end - match[1].length : token.end,
        prefix: match[0].slice(0, -match[1].length).toLowerCase(),
    };
}

/** Returns the index of the closing bracket matching `tokens[openIndex]`, or -1. */
export function findMatchingBracket(tokens: readonly Token[], openIndex: number): number {
    const opener = tokens[openIndex];
    if (!opener || opener.kind !== TokenKind.Operator || !"([{".includes(opener.text)) return -1;
    let depth = 0;
    for (let i = openIndex; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind !== TokenKind.Operator) continue;
        if ("([{".includes(token.text)) depth++;
        else if (")]}".includes(token.text) && --depth === 0) return i;
    }
    return -1;
}

/** Splits top-level comma-separated call arguments starting at the `(` at `openOffset`. */
export function splitCallArguments(source: string, openOffset: number, limit = source.length): { args: string[]; close: number } {
    if (source[openOffset] !== "(") return { args: [], close: openOffset };
    const tokens = tokenize(source, { start: openOffset, end: limit }, true, true);
    const closeIndex = findMatchingBracket(tokens, 0);
    const closeToken = closeIndex >= 0 ? tokens[closeIndex] : null;
    const close = closeToken ? closeToken.start : limit;
    const endIdx = closeIndex >= 0 ? closeIndex : tokens.length - 1;

    const args: string[] = [];
    let depth = 0;
    let argStart = openOffset + 1;
    for (let i = 1; i < endIdx; i++) {
        const token = tokens[i];
        if (token.kind === TokenKind.Operator) {
            if ("([{".includes(token.text)) depth++;
            else if (")]}".includes(token.text)) depth = Math.max(0, depth - 1);
            else if (token.text === "," && depth === 0) {
                const part = stripCommentsInRange(source, argStart, token.start, tokens, i).trim();
                if (part) args.push(part);
                argStart = token.end;
            }
        }
    }
    const tail = stripCommentsInRange(source, argStart, close, tokens, endIdx).trim();
    if (tail) args.push(tail);
    return { args, close };
}

function stripCommentsInRange(source: string, from: number, to: number, tokens: readonly Token[], limitIndex: number): string {
    let result = "";
    let prevEnd = -1;
    for (let i = 1; i < limitIndex; i++) {
        const token = tokens[i];
        if (token.end <= from) continue;
        if (token.start >= to) break;
        if (prevEnd >= 0) {
            const gap = source.slice(prevEnd, token.start);
            result += gap.includes("#") ? gap.replace(/#[^\r\n]*/g, "") : gap;
        }
        result += source.slice(token.start, token.end);
        prevEnd = token.end;
    }
    return result;
}

class Tokenizer {
    private tokens: Token[] = [];
    private brackets: Token[] = [];
    // First backslash on the line (used for indentation checks)
    private firstBackslash = -1;
    private readonly end: number;

    constructor(
        private readonly source: string,
        private pos: number,
        private readonly tolerant = false,
        private readonly allowBacktick = false
    ) {
        this.end = source.length;
    }

    run(isExpression: boolean): Token[] {
        const { tokens } = this;
        const indents: [col: number, alt: number][] = [];
        let isLineStart = false;

        while (this.pos < this.end) {
            try {
                if (this.skip(isExpression || this.brackets.length > 0)) continue;
                if (this.pos >= this.end) break;
                if (this.source.charCodeAt(this.pos) === Char.Newline) {
                    if (!isLineStart && this.tokens.length > 0) this.push(TokenKind.Newline, this.pos, this.pos);
                    isLineStart = true;
                    this.firstBackslash = -1;
                    this.pos++;
                    continue;
                }
                if (!this.tolerant) {
                    if (indents.length === 0) indents.push(this.measureIndent().widths);
                    else if (isLineStart) this.indent(indents);
                }
                isLineStart = false;
                this.token();
            } catch (error) {
                if (!(error instanceof PythonError)) throw error;
                // An error inside of a field leaves its tokens behind.
                this.tokens = tokens;
                this.tokens.push({ kind: TokenKind.Error, text: error.message, ...error.span });
                this.brackets = [];
                const newline = this.source.indexOf("\n", Math.max(this.pos, error.span.start));
                this.pos = newline < 0 || newline > this.end ? this.end : newline;
                isLineStart = false;
            }
        }

        const { end } = this;
        const [open] = this.brackets.slice(-1);
        if (open && !this.tolerant) this.tokens.push({ ...open, kind: TokenKind.Error, text: `This '${open.text}' is never closed.` });
        if (!isExpression) {
            if (!isLineStart && this.tokens.length > 0) this.push(TokenKind.Newline, end, end);
            if (!this.tolerant) {
                for (let depth = 1; depth < indents.length; depth++) this.push(TokenKind.Dedent, end, end);
            }
        }
        this.push(TokenKind.End, end, end);
        return this.tokens;
    }

    private push(kind: TokenKind, start: number, end: number, text = ""): void {
        this.tokens.push({ kind, start, end, text });
    }

    private fail(message: string, start: number, end = start + 1): never {
        throw new PythonError(message, { start, end: Math.min(end, this.end) });
    }

    // Consumes whitespace/comments; returns true if anything was skipped.
    private skip(newlines: boolean): boolean {
        const { source, end, pos: start } = this;
        while (this.pos < end) {
            const code = source.charCodeAt(this.pos);
            if (code === Char.Space || code === Char.Tab || code === 12 || code === Char.Return || (newlines && code === Char.Newline)) {
                this.pos++;
            } else if (code === Char.Hash) {
                const newline = source.indexOf("\n", this.pos);
                this.pos = newline < 0 || newline > end ? end : newline;
            } else if (code === Char.Backslash) {
                const size = source.charCodeAt(this.pos + 1) === Char.Return ? 3 : 2;
                if (source.charCodeAt(this.pos + size - 1) !== Char.Newline) {
                    if (this.tolerant) {
                        this.pos = Math.min(end, this.pos + 1);
                        continue;
                    }
                    this.fail("Only a new line may follow this backslash.", this.pos);
                }
                if (this.firstBackslash < 0) this.firstBackslash = this.pos;
                this.pos = Math.min(end, this.pos + size);
            } else {
                break;
            }
        }
        return this.pos > start;
    }

    // Computes CPython's 8-column and 1-column tab widths to detect mixed tabs/spaces.
    private measureIndent(): { lineStart: number; widths: [col: number, alt: number] } {
        const at = this.firstBackslash < 0 ? this.pos : this.firstBackslash;
        const lineStart = at === 0 ? 0 : this.source.lastIndexOf("\n", at - 1) + 1;
        let col = 0;
        let alt = 0;
        for (let i = lineStart; i < at; i++) {
            const code = this.source.charCodeAt(i);
            if (code === Char.Tab) {
                col = Math.floor(col / 8 + 1) * 8;
                alt += 1;
            } else {
                col += 1;
                alt += 1;
            }
        }
        return { lineStart, widths: [col, alt] };
    }

    private indent(indents: [col: number, alt: number][]): void {
        const { pos } = this;
        const { lineStart, widths } = this.measureIndent();
        const [col, alt] = widths;
        const [topCol, topAlt] = indents[indents.length - 1];
        if (col === topCol) {
            if (alt !== topAlt) this.fail("Inconsistent use of tabs and spaces in indentation.", lineStart, pos);
            return;
        }
        if (col > topCol) {
            if (alt <= topAlt) this.fail("Inconsistent use of tabs and spaces in indentation.", lineStart, pos);
            indents.push(widths);
            this.push(TokenKind.Indent, lineStart, pos);
            return;
        }
        while (col < indents[indents.length - 1][0] && indents.length > 1) {
            indents.pop();
            this.push(TokenKind.Dedent, pos, pos);
        }
        const [matchedCol, matchedAlt] = indents[indents.length - 1];
        if (col !== matchedCol) this.fail("This indentation does not match any line above.", lineStart, pos);
        if (alt !== matchedAlt) this.fail("Inconsistent use of tabs and spaces in indentation.", lineStart, pos);
    }

    private match(pattern: RegExp): RegExpExecArray | null {
        pattern.lastIndex = this.pos;
        return pattern.exec(this.source);
    }

    private token(): void {
        const { source, pos: start } = this;
        const code = source.charCodeAt(start);

        if (code === Char.DoubleQuote || code === Char.Quote || isWordStart(code)) {
            const string = this.match(STRING);
            if (string) {
                this.string(string[0].slice(0, -string[1].length).toLowerCase(), string[1]);
                return;
            }
        }
        const name = this.match(NAME);
        if (name) {
            this.pos += name[0].length;
            this.push(PYTHON_KEYWORDS.has(name[0]) ? TokenKind.Keyword : TokenKind.Name, start, this.pos, name[0]);
            return;
        }
        if (isDigit(code) || (code === Char.Dot && isDigit(source.charCodeAt(start + 1)))) {
            this.number();
            return;
        }

        const operator = this.match(OPERATOR)?.[0] ?? (this.allowBacktick && source[start] === "`" ? "`" : undefined);
        if (!operator) {
            if (this.tolerant) {
                this.pos++;
                this.push(TokenKind.Operator, start, this.pos, source.slice(start, this.pos));
                return;
            }
            const point = source.codePointAt(start)!;
            const char = String.fromCodePoint(point);
            const isVisible = /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(char);
            const description = isVisible ? `character '${char}'` : `invisible character U+${point.toString(16).toUpperCase().padStart(4, "0")}`;
            this.fail(`Python does not allow the ${description} here.`, start, start + char.length);
        }
        this.pos += operator.length;
        this.push(TokenKind.Operator, start, this.pos, operator);
        if ("([{".includes(operator)) {
            this.brackets.push(this.tokens[this.tokens.length - 1]);
        } else if (operator in CLOSING) {
            const open = this.brackets.pop();
            if (open?.text === CLOSING[operator] || this.tolerant) return;
            this.tokens.pop();
            this.fail(open ? `This '${operator}' does not match the '${open.text}' before it.` : `This '${operator}' was never opened.`, start);
        }
    }

    private number(): void {
        const { pos: start } = this;
        let text = this.match(NUMBER)![0];
        if (this.tolerant && text.endsWith(".") && start + text.length < this.end && isWordStart(this.source.charCodeAt(start + text.length))) {
            text = text.slice(0, -1);
        }
        this.pos += text.length;
        if (!this.tolerant) {
            if (text === "0" && /[bBoOxX]/.test(this.source[this.pos]) && this.pos < this.end)
                this.fail("This number is not complete.", start, this.pos + 1);
            if (LEADING_ZERO.test(text) && !OLD_OCTAL.test(text))
                this.fail("A number may not start with a zero. Octal numbers start with '0o'.", start, this.pos);
            if (this.pos < this.end && !this.match(AFTER_NUMBER)) this.fail("This number is not valid.", start, this.pos + 1);
        }
        this.push(TokenKind.Number, start, this.pos, text);
    }

    private string(prefix: string, quote: string): void {
        const { pos: start } = this;
        const literal: Literal = { isBytes: prefix.includes("b"), isFormatted: prefix.includes("f"), fields: [] };
        const isRaw = prefix.includes("r");
        this.pos += prefix.length + quote.length;
        if (literal.isFormatted) {
            this.formatted(start, quote, isRaw, literal.fields);
        } else {
            const contents = this.pos;
            this.closeString(start, quote);
            const last = Math.max(contents, this.pos - quote.length);
            if (!isRaw && !this.tolerant) this.checkEscapes(contents, last, literal.isBytes);
            if (literal.isBytes && !this.tolerant) {
                const other = /[^\0-\x7f]/.exec(this.source.slice(contents, last));
                if (other) this.fail("Bytes may only contain ASCII characters.", contents + other.index);
            }
        }
        this.tokens.push({ kind: TokenKind.String, start, end: this.pos, text: "", literal });
    }

    private closeString(start: number, quote: string): void {
        const { source, end } = this;
        while (this.pos < end) {
            const code = source.charCodeAt(this.pos);
            if (code === Char.Backslash) {
                const isCrlf = source.charCodeAt(this.pos + 1) === Char.Return && source.charCodeAt(this.pos + 2) === Char.Newline;
                this.pos = Math.min(end, this.pos + (isCrlf ? 3 : 2));
            } else if (source.startsWith(quote, this.pos)) {
                this.pos += quote.length;
                if (this.pos > end) break;
                return;
            } else if (code === Char.Newline && quote.length === 1) {
                break;
            } else {
                this.pos++;
            }
        }
        if (!this.tolerant) this.fail(NEVER_CLOSED, start, this.pos);
    }

    private checkEscapes(start: number, end: number, isBytes: boolean): void {
        for (let at = this.source.indexOf("\\", start); at >= 0 && at < end; at = this.source.indexOf("\\", at)) {
            at += checkEscape(this.source, at, isBytes);
        }
    }

    // F-strings (PEP 701 arbitrary expressions inside fields in Python 3.12+)

    private formatted(start: number, quote: string, isRaw: boolean, fields: Token[][]): void {
        while (this.pos < this.end) {
            if (this.source.startsWith(quote, this.pos)) {
                this.pos += quote.length;
                return;
            }
            const char = this.source[this.pos];
            if (char === "\n" && quote.length === 1) break;
            const isDouble = this.source[this.pos + 1] === char;
            if ((char === "{" || char === "}") && isDouble) this.pos += 2;
            else if (char === "}") {
                if (this.tolerant) this.pos++;
                else this.fail("A single '}' is not allowed in a formatted string.", this.pos);
            } else if (char === "{") this.field(quote, isRaw, fields, 0);
            else this.plainText(isRaw);
        }
        if (!this.tolerant) this.fail(NEVER_CLOSED, start, this.pos);
    }

    private plainText(isRaw: boolean): void {
        if (this.source[this.pos] !== "\\") {
            this.pos++;
            return;
        }
        const next = this.source[this.pos + 1];
        if (next === "{" || next === "}") this.pos++;
        else {
            const isCrlf = next === "\r" && this.source[this.pos + 2] === "\n";
            this.pos = Math.min(this.end, this.pos + (isRaw || this.tolerant ? (isCrlf ? 3 : 2) : checkEscape(this.source, this.pos, false)));
        }
    }

    private field(quote: string, isRaw: boolean, fields: Token[][], depth: number): void {
        const open = this.pos++;
        if (depth > 2) {
            if (this.tolerant) return;
            this.fail("The fields of this string are nested too deeply.", open);
        }
        const { tokens, brackets } = this;
        this.tokens = [];
        this.brackets = [];
        const restore = () => {
            if (this.tokens.length > 0) fields.push(this.tokens);
            this.tokens = tokens;
            this.brackets = brackets;
        };
        const unclosed = () => this.fail("This '{' is never closed.", open);
        const skip = (): string | null => {
            while (this.skip(true));
            if (this.pos >= this.end) {
                if (this.tolerant) return null;
                unclosed();
            }
            return this.source[this.pos];
        };

        for (;;) {
            const char = skip();
            if (char === null) {
                restore();
                return;
            }
            if (this.brackets.length === 0 && (char === "}" || char === ":" || (char === "!" && this.source[this.pos + 1] !== "="))) break;
            if (this.tolerant && this.brackets.length === 0 && this.source.startsWith(quote, this.pos)) {
                restore();
                return;
            }
            try {
                this.token();
            } catch (error) {
                const isUnclosed = error instanceof PythonError && error.message === NEVER_CLOSED;
                // The closing quote was read as an opening one.
                if (isUnclosed && this.source.startsWith(quote, error.span.start)) unclosed();
                throw error;
            }
        }
        if (this.tokens.length === 0 && !this.tolerant) this.fail("This field needs an expression.", open, this.pos + 1);
        if (this.tokens.length > 0) {
            this.push(TokenKind.End, this.pos, this.pos + 1, this.source[this.pos]);
            fields.push(this.tokens);
        }
        this.tokens = tokens;
        this.brackets = brackets;

        if (this.source[this.pos] === "!") {
            this.pos++;
            const conversion = this.match(NAME)?.[0];
            if (!conversion || !/^[rsa]$/.test(conversion)) {
                if (!this.tolerant) this.fail("Expected 'r', 's' or 'a' after the '!'.", this.pos);
            } else {
                this.pos++;
            }
        }
        if (this.source[this.pos] === ":") {
            this.pos++;
            this.format(quote, isRaw, fields, depth, unclosed);
            if (skip() === null) return;
        }
        if (this.source[this.pos] !== "}") {
            if (this.tolerant) return;
            unclosed();
        }
        this.pos++;
    }

    private format(quote: string, isRaw: boolean, fields: Token[][], depth: number, unclosed: () => never): void {
        while (this.pos < this.end) {
            const char = this.source[this.pos];
            if (quote.length === 1 && char === "\n") {
                if (this.tolerant) return;
                unclosed();
            }
            if (char === "{") this.field(quote, isRaw, fields, depth + 1);
            else if (char === "}") return;
            else if (this.source.startsWith(quote, this.pos)) {
                if (this.tolerant) return;
                unclosed();
            } else this.plainText(isRaw);
        }
        if (!this.tolerant) unclosed();
    }
}

// Validates and returns the length of an escape sequence.
function checkEscape(source: string, at: number, isBytes: boolean): number {
    ESCAPE.lastIndex = at;
    const match = ESCAPE.exec(source);
    if (!match) return 1;
    const [text, short, medium, long, name] = match;
    const kind = text[1];
    const isIncomplete = isBytes
        ? kind === "x" && !short
        : (kind === "x" && !short) ||
          (kind === "u" && !medium) ||
          (kind === "U" && !(long && parseInt(long, 16) <= 0x10ffff)) ||
          (kind === "N" && !name);
    if (isIncomplete) throw new PythonError(`This '\\${kind}' escape is not complete.`, { start: at, end: at + 2 });
    return text.length;
}
