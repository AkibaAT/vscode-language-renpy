import { Argument, Arguments, Expression, Issue, IssueCode, Name, Parameter, Parameters, Span, StringLiteral } from "./ast";
import { Char, detach, escapedNewline, isDigit, isQuote, isSpace, isWordPart, isWordStart } from "./characters";
import { LogicalLine } from "./logical-lines";

const KEYWORDS = new Set(["as", "if", "in", "return", "with", "while"]);
const IMAGE_KEYWORDS = new Set(["behind", "at", "onlayer", "with", "zorder", "transform"]);
const WORD_OPERATORS = new Set(["or", "and", "not", "in", "is"]);
const FLOAT = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const PYTHON_STRING = /(?:[bB][rR]?|[rR][bBfF]?|[fF][rR]?|[uU])?("""|'''|"|')/y;

interface ExpressionOptions {
    comma?: boolean;
    operator?: boolean;
    image?: boolean;
}

/**
 * Reads the lines of one block, following the rules of `renpy.lexer.Lexer`.
 *
 * Reading never throws. The first problem on a line is recorded and later
 * ones on the same line are dropped, so callers can carry on.
 */
export class Lexer {
    pos = 0;
    private index = -1;
    private current: LogicalLine;
    private failed = false;

    constructor(
        readonly source: string,
        private readonly block: LogicalLine[],
        readonly issues: Issue[]
    ) {
        this.current = block[0] ?? { start: 0, end: 0, indent: 0, children: [] };
    }

    get line(): LogicalLine {
        return this.current;
    }

    get hasFailed(): boolean {
        return this.failed;
    }

    resetFailed(): void {
        this.failed = false;
    }

    advance(): boolean {
        this.index++;
        if (this.index >= this.block.length) return false;
        this.current = this.block[this.index];
        this.pos = this.current.start;
        this.failed = false;
        return true;
    }

    /** Moves to the next line if it starts with one of `words`. */
    advanceTo(words: readonly string[]): string | null {
        const next = this.block[this.index + 1];
        if (!next) return null;
        let end = next.start;
        while (end < next.end && isWordPart(this.source.charCodeAt(end))) end++;
        const word = this.source.slice(next.start, end);
        if (!words.includes(word)) return null;
        this.advance();
        this.pos = end;
        return word;
    }

    child(issues: Issue[] = this.issues): Lexer {
        return new Lexer(this.source, this.current.children, issues);
    }

    fail(message: string, code: IssueCode = "syntax", span?: Span): null {
        if (!this.failed) {
            this.failed = true;
            const start = span?.start ?? Math.min(this.pos, this.current.end);
            this.issues.push({ start, end: span?.end ?? Math.max(start, this.current.end), message, code });
        }
        return null;
    }

    require<T>(value: T | null, what: string): T | null {
        return value ?? this.fail(`Expected ${what}.`);
    }

    requireText(text: string): boolean {
        if (this.match(text)) return true;
        this.fail(`Expected '${text}'.`);
        return false;
    }

    expectEol(): void {
        if (!this.eol()) this.fail("Expected the end of the line.");
    }

    expectBlock(statement: string, code?: IssueCode): void {
        if (this.current.children.length === 0) this.fail(`The ${statement} statement expects a non-empty block.`, code);
    }

    expectNoBlock(statement: string): void {
        const child = this.current.children[0];
        if (child) {
            const message = `This line is indented, but the ${statement} statement above does not take a block.`;
            this.fail(message, "indentation", { start: child.start, end: child.end });
        }
    }

    skipSpace(): void {
        const { source } = this;
        const { end } = this.current;
        while (this.pos < end) {
            const code = source.charCodeAt(this.pos);
            if (isSpace(code)) {
                this.pos++;
            } else if (code === Char.Hash) {
                const newline = source.indexOf("\n", this.pos);
                this.pos = newline < 0 || newline > end ? end : newline;
            } else {
                const skip = escapedNewline(source, this.pos);
                if (!skip) return;
                this.pos += skip;
            }
        }
        this.pos = end;
    }

    eol(): boolean {
        this.skipSpace();
        return this.pos >= this.current.end;
    }

    match(text: string): boolean {
        this.skipSpace();
        if (!this.source.startsWith(text, this.pos) || this.pos + text.length > this.current.end) return false;
        this.pos += text.length;
        return true;
    }

    keyword(word: string): boolean {
        const start = this.pos;
        if (this.match(word) && !(this.pos < this.current.end && isWordPart(this.source.charCodeAt(this.pos)))) return true;
        this.pos = start;
        return false;
    }

    word(): Name | null {
        this.skipSpace();
        const start = this.pos;
        if (start >= this.current.end || !isWordStart(this.source.charCodeAt(start))) return null;
        return this.nameTo(start, this.wordEnd(start));
    }

    name(): Name | null {
        const start = this.pos;
        const word = this.word();
        if (word && (KEYWORDS.has(word.text) || this.isStringPrefix(word.text, ["r", "u", "ur"]))) {
            this.pos = start;
            return null;
        }
        return word;
    }

    /** Parses dotted identifiers such as `store.name`. */
    dottedName(): Name | null {
        const first = this.name();
        if (!first) return null;
        let text = first.text;
        let { end } = first;
        while (this.match(".")) {
            const next = this.require(this.name(), "a name after the dot");
            if (!next) break;
            text += `.${next.text}`;
            end = next.end;
        }
        return { start: first.start, end, text };
    }

    /** Parses a global, qualified, or local label name. */
    labelName(): Name | null {
        const start = this.pos;
        const first = this.name();
        const dotStart = this.pos;
        if (!this.match(".")) return first;
        const local = this.name();
        if (!local) {
            this.pos = start;
            return null;
        }
        return {
            start: first ? first.start : dotStart + this.source.slice(dotStart, local.start).lastIndexOf("."),
            end: local.end,
            text: `${first?.text ?? ""}.${local.text}`,
        };
    }

    imageNameComponent(): Name | null {
        this.skipSpace();
        const start = this.pos;
        let end = start;
        while (end < this.current.end) {
            const code = this.source.charCodeAt(end);
            if (code !== Char.Minus && !isWordPart(code)) break;
            end++;
        }
        if (end === start) return null;
        const name = this.nameTo(start, end);
        if (KEYWORDS.has(name.text) || IMAGE_KEYWORDS.has(name.text) || this.isStringPrefix(name.text, ["r", "u"])) {
            this.pos = start;
            return null;
        }
        return name;
    }

    integer(): Name | null {
        this.skipSpace();
        const start = this.pos;
        const sign = this.source.charCodeAt(start);
        let end = sign === Char.Plus || sign === Char.Minus ? start + 1 : start;
        const digits = end;
        while (end < this.current.end && isDigit(this.source.charCodeAt(end))) end++;
        return end === digits ? null : this.nameTo(start, end);
    }

    /** A run of word characters that may start with a digit. */
    hash(): Name | null {
        this.skipSpace();
        const end = this.wordEnd(this.pos);
        return end === this.pos ? null : this.nameTo(this.pos, end);
    }

    string(): StringLiteral | null {
        this.skipSpace();
        const { source } = this;
        const { end } = this.current;
        const start = this.pos;
        const raw = source[start] === "r";
        const open = raw ? start + 1 : start;
        const quote = source.charCodeAt(open);
        if (open >= end || !isQuote(quote)) return null;

        const triple = source.charCodeAt(open + 1) === quote && source.charCodeAt(open + 2) === quote;
        this.pos = this.closeString(open + (triple ? 3 : 1), quote, triple);
        return { start, end: this.pos, raw, triple };
    }

    rest(): Expression | null {
        this.skipSpace();
        const start = this.pos;
        this.pos = this.current.end;
        return start < this.pos ? { start, end: this.pos } : null;
    }

    /** Parses remaining line tokens as Python string literals. */
    pythonStrings(): Expression | null {
        this.skipSpace();
        const start = this.pos;
        let end = start;
        while (this.pythonString()) {
            const literal = this.source.slice(end, this.pos).trim();
            const isTriple = /^(?:[bB][rR]?|[rR][bBfF]?|[fF][rR]?|[uU])?(?:"""|''')/.test(literal);
            if (!isTriple && hasUnescapedNewline(literal)) break;
            end = this.pos;
        }
        if (end > start && this.pos === end && this.eol()) return { start, end };
        this.pos = start;
        return null;
    }

    /** Python up to, but not including, one of the `stops`. */
    delimitedPython(stops: string): Expression | null {
        this.skipSpace();
        const start = this.pos;
        let end = start;
        while (!this.eol()) {
            const char = this.source[this.pos];
            if (stops.includes(char)) return { start, end };
            if (!this.pythonString() && !this.parenthesised()) this.pos++;
            end = this.pos;
        }
        return this.fail(`Expected one of '${stops}' before the end of the line.`);
    }

    /** Python up to the colon that ends a clause. */
    condition(): Expression | null {
        const expression = this.delimitedPython(":");
        if (expression && expression.start === expression.end) return this.fail("Expected a Python expression.");
        return expression;
    }

    simpleExpression({ comma = false, operator = true, image = false }: ExpressionOptions = {}): Expression | null {
        this.skipSpace();
        const start = this.pos;
        let end = start;

        for (;;) {
            while (this.operator()) end = this.pos;
            if (this.eol()) break;

            const before = this.pos;
            if (!this.pythonString() && !this.expressionName(image) && !this.float() && !this.parenthesised()) {
                this.pos = before;
                break;
            }
            end = this.pos;

            while (!this.eol()) {
                if (this.match(".")) {
                    if (!this.require(this.word(), "a name after the dot")) return { start, end: this.pos };
                } else if (!this.parenthesised()) {
                    break;
                }
                end = this.pos;
            }

            if ((operator && this.operator()) || (comma && this.match(","))) {
                end = this.pos;
                continue;
            }
            break;
        }

        return start < end ? { start, end } : null;
    }

    expressionList(image = false): Expression[] {
        const first = this.require(this.simpleExpression({ image }), "an expression");
        const list = first ? [first] : [];
        while (first && this.match(",")) {
            const next = this.simpleExpression({ image });
            if (!next) break;
            list.push(next);
        }
        return list;
    }

    arguments(): Arguments | null {
        this.skipSpace();
        const { pos: start } = this;
        if (!this.match("(")) return null;

        const items: Argument[] = [];
        const names = new Set<string>();
        let keywordSeen = false;

        while (!this.match(")") && !this.eol()) {
            const star = this.match("**") ? "**" : this.match("*") ? "*" : "";
            let name: Name | null = null;
            if (!star) {
                const before = this.pos;
                name = this.word();
                if (name && this.match("=") && !this.match("=")) {
                    if (names.has(name.text)) this.fail(`The keyword argument '${name.text}' is repeated.`, "syntax", name);
                    names.add(name.text);
                    keywordSeen = true;
                } else {
                    name = null;
                    this.pos = before;
                    if (keywordSeen) this.fail("A positional argument follows a keyword argument.");
                }
            }

            const value = this.delimitedPython("),");
            if (!value) break;
            items.push({ star, name, value });
            if (this.match(")")) break;
            this.match(",");
        }

        return { start, end: this.pos, items };
    }

    parameters(): Parameters | null {
        this.skipSpace();
        const { pos: start } = this;
        if (!this.match("(")) return null;

        const items: Parameter[] = [];
        const names = new Set<string>();
        let keywordOnly = false;
        let bareStar = false;
        let slash = false;
        let defaults = false;

        while (!this.match(")") && !this.eol()) {
            if (this.match("/")) {
                if (keywordOnly || slash || items.length === 0) this.fail("The '/' marker is not allowed here.");
                slash = true;
            } else {
                const star = this.match("**") ? "**" : this.match("*") ? "*" : "";
                if (star === "*") {
                    if (keywordOnly) this.fail("The '*' marker may appear only once.");
                    keywordOnly = true;
                }

                const name = this.name();
                if (name) {
                    if (names.has(name.text)) this.fail(`The parameter '${name.text}' is repeated.`, "syntax", name);
                    names.add(name.text);
                    let value: Expression | null = null;
                    if (this.match("=")) {
                        if (star) this.fail(`The parameter '${star}${name.text}' cannot have a default value.`);
                        value = this.delimitedPython("),");
                        if (value && value.start === value.end) this.fail(`The parameter '${name.text}' has an empty default value.`);
                        defaults = true;
                    } else if (!star && defaults && !keywordOnly) {
                        this.fail(`The parameter '${name.text}' needs a default value.`, "syntax", name);
                    }
                    items.push({ star, name, default: value });
                    if (star !== "*") bareStar = false;
                } else if (star === "*") {
                    bareStar = true;
                } else {
                    this.fail("Expected a parameter name.");
                    break;
                }

                if (star === "**") {
                    this.match(",");
                    if (!this.match(")")) this.fail("No parameter can follow a '**' parameter.");
                    break;
                }
            }

            if (this.match(")")) break;
            if (!this.requireText(",")) break;
        }

        if (bareStar) this.fail("A bare '*' must be followed by a parameter.");
        return { start, end: this.pos, items };
    }

    private nameTo(start: number, end: number): Name {
        this.pos = end;
        return { start, end, text: detach(this.source.slice(start, end)) };
    }

    private wordEnd(start: number): number {
        let end = start;
        while (end < this.current.end && isWordPart(this.source.charCodeAt(end))) end++;
        return end;
    }

    private isStringPrefix(word: string, prefixes: readonly string[]): boolean {
        return word.length < 3 && prefixes.includes(word) && this.pos < this.current.end && isQuote(this.source.charCodeAt(this.pos));
    }

    private closeString(from: number, quote: number, triple: boolean): number {
        const { end } = this.current;
        let at = from;
        while (at < end) {
            const code = this.source.charCodeAt(at);
            if (code === Char.Backslash) at += 2;
            else if (code !== quote) at++;
            else if (!triple) return at + 1;
            else if (this.source.charCodeAt(at + 1) === quote && this.source.charCodeAt(at + 2) === quote) return at + 3;
            else at++;
        }
        return end;
    }

    private pythonString(): boolean {
        this.skipSpace();
        PYTHON_STRING.lastIndex = this.pos;
        const code = this.source.charCodeAt(this.pos);
        if (code !== Char.DoubleQuote && code !== Char.Quote && !isWordStart(code)) return false;
        const match = PYTHON_STRING.exec(this.source);
        if (!match || this.pos + match[0].length > this.current.end) return false;
        this.pos = this.closeString(this.pos + match[0].length, match[1].charCodeAt(0), match[1].length === 3);
        return true;
    }

    private expressionName(image: boolean): boolean {
        const start = this.pos;
        const name = this.name();
        if (!name || (image && IMAGE_KEYWORDS.has(name.text))) {
            this.pos = start;
            return false;
        }
        return true;
    }

    private float(): boolean {
        this.skipSpace();
        FLOAT.lastIndex = this.pos;
        const match = FLOAT.exec(this.source);
        if (!match || this.pos + match[0].length > this.current.end) return false;
        this.pos += match[0].length;
        return true;
    }

    private parenthesised(): boolean {
        this.skipSpace();
        const { source } = this;
        const { end } = this.current;
        let depth = 0;
        while (this.pos < end) {
            const code = source.charCodeAt(this.pos);
            if (code === Char.OpenParen || code === Char.OpenBracket || code === Char.OpenBrace) {
                depth++;
                this.pos++;
            } else if (depth === 0) {
                return false;
            } else if (code === Char.CloseParen || code === Char.CloseBracket || code === Char.CloseBrace) {
                this.pos++;
                if (--depth === 0) return true;
            } else if (code === Char.DoubleQuote || code === Char.Quote) {
                this.pythonString();
            } else if (code === Char.Hash) {
                this.skipSpace();
            } else {
                this.pos++;
            }
        }
        return depth > 0;
    }

    private operator(): boolean {
        this.skipSpace();
        if (this.pos >= this.current.end) return false;
        const first = this.source[this.pos];
        const second = this.source[this.pos + 1];

        switch (first) {
            case "<":
                this.pos += second === ">" || second === "<" || second === "=" ? 2 : 1;
                return true;
            case ">":
                this.pos += second === ">" || second === "=" ? 2 : 1;
                return true;
            case "!":
            case "=":
            case ":":
                if (second !== "=") return false;
                this.pos += 2;
                return true;
            case "|":
            case "^":
            case "&":
            case "+":
            case "-":
            case "*":
            case "/":
            case "%":
            case "~":
            case "@":
                this.pos++;
                return true;
            case "a":
            case "i":
            case "n":
            case "o": {
                const end = this.wordEnd(this.pos);
                if (end - this.pos > 3 || !WORD_OPERATORS.has(this.source.slice(this.pos, end))) return false;
                this.pos = end;
                return true;
            }
            default:
                return false;
        }
    }
}

function hasUnescapedNewline(literal: string): boolean {
    for (let at = 0; at < literal.length; at++) {
        if (literal[at] === "\\") at += (escapedNewline(literal, at) || 2) - 1;
        else if (literal[at] === "\n" || literal[at] === "\r") return true;
    }
    return false;
}
