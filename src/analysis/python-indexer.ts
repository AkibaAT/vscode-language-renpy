import { Span } from "src/parser/ast";
import { PYTHON_KEYWORDS } from "src/parser/python/constants";
import { PythonMode } from "src/parser/python/python-errors";
import { stringContents, Token, tokenize, TokenKind } from "src/parser/python/tokenizer";

import { classPath } from "./class-model";
import { NamingArgument, namingArgument } from "./name-strings";
import { ChunkIndex, ClassDeclaration, Occurrence, Role, SymbolKind } from "./occurrence";
import { Scope } from "./scope";

const KEYWORDS = PYTHON_KEYWORDS;
const COMPOUND = new Set(["if", "elif", "else", "for", "while", "with", "try", "except", "finally", "def", "class", "async", "match", "case"]);
const ASSIGNMENT = /^(?:[-+*/%&|^@]|\*\*|\/\/|<<|>>)?=$/;
const SCREEN_LISTS = new Set(["overlay_screens", "always_shown_screens"]);
const TEXT_CALLS = new Set([
    "store:_",
    "store:__",
    "store:Text",
    "store:Notify",
    "store:Confirm",
    "store:Tooltip",
    "store:Character",
    "store:ADVCharacter",
    "store:NVLCharacter",
    "store:DynamicCharacter",
    "store:renpy.say",
    "store:renpy.notify",
    "store:renpy.input",
    "store:renpy.substitute",
    "store:renpy.display_menu",
    "store:ui.text",
    "store:ui.textbutton",
]);
const TEXT_TAG = /(?<!\{)(?:\{\{)*\{(a|image)?=([^{}]*)\}/g;

/** A Python statement, without the block under it. */
interface PythonLine {
    indent: number;
    tokens: Token[];
}

const isWord = (token: Token | undefined): token is Token & { kind: TokenKind.Name | TokenKind.Keyword } =>
    token !== undefined && (token.kind === TokenKind.Name || token.kind === TokenKind.Keyword);

const isCodeToken = (token: Token): boolean =>
    token.kind === TokenKind.Name ||
    token.kind === TokenKind.Keyword ||
    token.kind === TokenKind.Number ||
    token.kind === TokenKind.String ||
    token.kind === TokenKind.Operator;

/** Splits Python source into statements using the shared Python tokenizer, joining bracketed lines. */
export function readPythonLines(source: string, start: number, end: number): PythonLine[] {
    const rawTokens = tokenize(source, { start, end }, false, true);
    const lines: PythonLine[] = [];
    let line: PythonLine | null = null;

    for (const token of rawTokens) {
        if (token.kind === TokenKind.Newline || token.kind === TokenKind.End) {
            line = null;
            continue;
        }
        if (!isCodeToken(token)) continue;
        if (!line) {
            line = { indent: token.start - (source.lastIndexOf("\n", token.start - 1) + 1), tokens: [] };
            lines.push(line);
        }
        line.tokens.push(token);
    }
    return lines;
}

// Callable target owning a pair of call brackets.
interface Call {
    /** Key of the callable, when it is known. */
    key: string | null;
    method: string | null;
    naming: NamingArgument | undefined;
    /** Store path of the first argument. */
    firstPath: string | null;
    argument: number;
    keyword: string | null;
}

/** Indexes symbol occurrences inside Python code and interpolated strings. */
export class PythonIndexer {
    // Classes indexed by the key of their `self` parameter (for `ownerKey`).
    private readonly objects = new Map<string, ClassDeclaration>();
    // Active class method's `self` target, scoped to the current method body.
    private activeObject: { declaration: ClassDeclaration; isInitializer: boolean } | null = null;
    // True while indexing an expression whose string literals undergo Ren'Py text substitution.
    private interpolateStrings = false;
    // Per-chunk token cache so define/default/python-hide/screen spans are only tokenized once.
    private readonly lineCache = new Map<string, PythonLine[]>();
    private readonly splitLineCache = new Map<string, PythonLine[]>();

    constructor(
        private readonly source: string,
        private readonly index: ChunkIndex,
        private readonly interpolatesFields: boolean
    ) {}

    private readLines(span: Span): PythonLine[] {
        const key = `${span.start}:${span.end}`;
        let lines = this.lineCache.get(key);
        if (!lines) {
            lines = readPythonLines(this.source, span.start, span.end);
            this.lineCache.set(key, lines);
        }
        return lines;
    }

    private readSplitLines(span: Span): PythonLine[] {
        const key = `${span.start}:${span.end}`;
        let lines = this.splitLineCache.get(key);
        if (!lines) {
            lines = splitInlineBlocks(this.readLines(span));
            this.splitLineCache.set(key, lines);
        }
        return lines;
    }

    add(span: Span, key: string, role: Role, kind: SymbolKind | null = null): void {
        this.index.occurrences.push({ start: span.start, end: span.end, key, role, kind });
    }

    expression(span: Span | null, scope: Scope, interpolateStrings = false): void {
        if (!span) return;
        this.index.python.push({ start: span.start, end: span.end, mode: "eval" });
        const previous = this.interpolateStrings;
        this.interpolateStrings = interpolateStrings;
        try {
            this.names(span, scope);
        } finally {
            this.interpolateStrings = previous;
        }
    }

    /** Indexes names in an expression that Ren'Py may not parse as full Python. */
    names(span: Span, scope: Scope): void {
        if (span.start >= span.end) return;
        const tokens = this.readLines(span).flatMap((line) => line.tokens);
        this.range(tokens, 0, tokens.length, scope, null);
    }

    // Notes what a name is assigned, to find its class.
    assigned(key: string, value: Span | null, scope: Scope): void {
        if (!value) return;
        const tokens = this.readLines(value).flatMap((line) => line.tokens);
        this.value(key, tokens, 0, tokens.length, scope);
    }

    /** Indexes screen names listed as string literals in a config setting. */
    screenList(setting: string, span: Span | null): void {
        if (!span || !SCREEN_LISTS.has(setting)) return;
        for (const { tokens } of this.readLines(span)) this.screenNames(tokens);
    }

    // Statements, where assignments get `assignment` as their role.
    code(span: Span | null, scope: Scope, assignment: "definition" | "write", mode: PythonMode = "exec"): void {
        if (!span) return;
        this.index.python.push({ start: span.start, end: span.end, mode });
        this.block(this.readSplitLines(span), scope, assignment);
    }

    /** Collects names that the span binds in its own scope. */
    collect(span: Span | null, scope: Scope): void {
        if (span) this.collectBindings(this.readSplitLines(span), scope);
    }

    closeScope(scope: Scope): void {
        const names = scope.names;
        if (names.size > 0) this.index.scopes.push({ ...scope.span, names, store: scope.store });
    }

    // Text as Ren'Py displays it, with `[interpolation]` and `{tags}`.
    text(span: Span, scope: Scope): void {
        const text = this.source.slice(span.start, span.end);
        if (text.includes("[")) this.interpolation(text, span.start, scope);
        if (!text.includes("=")) return;
        for (const match of text.matchAll(TEXT_TAG)) {
            const start = span.start + match.index + match[0].indexOf("=") + 1;
            if (match[1] === undefined) this.name(match[2], start, "style:", "optional");
            else if (match[1] === "image") this.name(match[2], start, "image:", "optional");
            else this.link(match[2], start);
        }
    }

    label(text: string, start: number, role: Role): void {
        const dot = text.lastIndexOf(".");
        if (dot > 0) this.add({ start, end: start + dot }, `label:${text.slice(0, dot)}`, "qualifier");
        this.add({ start: start + dot + 1, end: start + text.length }, `label:${text}`, role, "label");
    }

    /** Records occurrences for a dotted name in a store. */
    private storePath(text: string, start: number, scope: Scope, role: Role, kind: SymbolKind | null = null): void {
        const parts = text.split(".");
        let at = start;
        const spans = parts.map((part) => {
            const span = { start: at, end: at + part.length };
            at = span.end + 1;
            return span;
        });
        this.chain(parts, spans, scope, role, kind);
    }

    private screenNames(tokens: Token[]): void {
        for (const token of tokens) {
            if (token.kind !== TokenKind.String) continue;
            const { start, end } = stringContents(this.source, token);
            const name = this.source.slice(start, end);
            if (/^\w+$/.test(name)) this.add({ start, end }, `screen:${name}`, "optional", "screen");
        }
    }

    private name(text: string, start: number, prefix: string, role: Role): void {
        if (/^[\w ]+$/.test(text)) this.add({ start, end: start + text.length }, prefix + text, role);
    }

    private link(target: string, start: number): void {
        const colon = target.indexOf(":");
        const protocol = target.slice(0, Math.max(0, colon));
        const name = /^[\w.]+/.exec(target.slice(colon + 1))?.[0];
        if (!name) return;
        const at = start + colon + 1;
        if (protocol === "jump" || protocol === "call") this.label(name, at, "reference");
        else if (protocol === "" && name === target) this.label(name, at, "optional");
        else if (protocol === "show" || protocol === "showmenu")
            this.add({ start: at, end: at + name.length }, `screen:${name}`, "optional", "screen");
    }

    private interpolation(text: string, offset: number, scope: Scope): void {
        let at = 0;
        while (at < text.length) {
            const char = text[at];
            if (char === "\\" || (char === "[" && text[at + 1] === "[")) {
                at += 2;
                continue;
            }
            if (char !== "[") {
                at++;
                continue;
            }
            const start = at + 1;
            let end = start;
            let stop = -1;
            let depth = 1;
            let quote = "";
            for (; end < text.length; end++) {
                const current = text[end];
                if (quote) {
                    if (current === "\\") end++;
                    else if (text.startsWith(quote, end)) {
                        end += quote.length - 1;
                        quote = "";
                    }
                    continue;
                }
                if (current === '"' || current === "'") {
                    quote = text.startsWith(current.repeat(3), end) ? current.repeat(3) : current;
                    end += quote.length - 1;
                    continue;
                }
                if ("[(".includes(current)) depth++;
                else if ("])".includes(current)) depth--;
                if (depth === 0) break;
                const isFlag = current === "!" && text[end + 1] !== "=";
                if (depth === 1 && stop < 0 && (isFlag || current === ":")) stop = end;
            }
            if (this.interpolatesFields) {
                const key = text.indexOf("[", start);
                if (key >= 0 && key < end) stop = stop < 0 ? key : Math.min(key, stop);
            }
            if (depth === 0) this.names({ start: offset + start, end: offset + (stop < 0 ? end : stop) }, scope);
            at = end + 1;
        }
    }

    private chain(parts: string[], spans: Span[], scope: Scope, role: Role, kind: SymbolKind | null): void {
        const local = scope.local(parts[0]);
        if (local) {
            this.add(spans[0], local.key, parts.length > 1 ? "reference" : role, local.kind);
            this.attributes(this.ownerKey(local.key), parts.slice(1), spans.slice(1), role, kind);
            return;
        }

        let from = 0;
        if (parts[0] === "renpy" && parts[1] === "store") from = 2;
        else if (parts[0] === "store") from = 1;
        for (let index = from; index < parts.length; index++) {
            const path = parts.slice(from, index + 1).join(".");
            const isLast = index === parts.length - 1;
            this.add(spans[index], from > 0 ? `store:${path}` : scope.storeKey(path), isLast ? role : "qualifier", isLast ? kind : null);
        }
    }

    private attributes(owner: string, parts: string[], spans: Span[], role: Role, kind: SymbolKind | null): void {
        parts.forEach((_, index) => {
            const isLast = index === parts.length - 1;
            this.add(spans[index], `${owner}.${parts.slice(0, index + 1).join(".")}`, isLast ? role : "qualifier", isLast ? kind : null);
        });
    }

    // Index prefix for attributes of a local variable.
    private ownerKey(local: string): string {
        const declaration = this.objects.get(local);
        return declaration ? `member:${declaration.path}` : local;
    }

    private keyOf(parts: string[], scope: Scope): string {
        const local = scope.local(parts[0]);
        if (local) return parts.length > 1 ? [this.ownerKey(local.key), ...parts.slice(1)].join(".") : local.key;
        const path = parts.join(".");
        const absolute = path.replace(/^(?:renpy\.)?store\./, "");
        return absolute === path ? scope.storeKey(path) : `store:${absolute}`;
    }

    private value(key: string, tokens: Token[], from: number, to: number, scope: Scope, isType = false): void {
        const end = nameEnd(tokens, from, to);
        if (end === from) return;
        const isCall = tokens[end]?.text === "(" && end < to && closing(tokens, end, to) >= to - 1;
        if (end < to && !isCall) return;
        const parts = tokens.slice(from, end).filter(isWord);
        const value = this.keyOf(
            parts.map(({ text }) => text),
            scope
        );
        this.index.values.push({ key, value, isCall: isCall || isType });
    }

    private range(tokens: Token[], from: number, to: number, scope: Scope, call: Call | null): void {
        let at = from;
        while (at < to) {
            const token = tokens[at];
            if (token.kind === TokenKind.String) {
                this.string(token, scope, call);
                at++;
            } else if (isWord(token)) {
                at = this.nameToken(tokens, at, from, to, scope, call);
            } else if (token.kind === TokenKind.Operator && "([{".includes(token.text)) {
                const close = closing(tokens, at, to);
                this.group(tokens, at + 1, close, scope, null);
                at = close + 1;
            } else {
                if (call && token.text === ",") {
                    call.argument++;
                    call.keyword = null;
                }
                at++;
            }
        }
    }

    private nameToken(tokens: Token[], at: number, from: number, to: number, scope: Scope, call: Call | null): number {
        const token = tokens[at];
        if (token.text === "lambda") return this.lambda(tokens, at, to, scope);
        if (KEYWORDS.has(token.text)) return at + 1;

        if (call && at + 1 < to && tokens[at + 1].text === "=") {
            if (call.key) this.add(token, `argument:${call.key}:${token.text}`, "reference", "parameter");
            if (call.method) this.add(token, `method:${call.method}:${token.text}`, "reference");
            call.keyword = token.text;
            return at + 2;
        }

        const owner = token.text === "super" && tokens[at + 1]?.text === "(" ? scope.enclosingClass : null;
        if (owner && tokens[at - 1]?.text !== ".") return this.superCall(tokens, at, to, scope, owner);

        let end = at + 1;
        while (end + 1 < to && tokens[end].text === "." && isWord(tokens[end + 1])) end += 2;
        const names = tokens.slice(at, end).filter(isWord);
        const parts = names.map((entry) => entry.text);
        const isWalrus = parts.length === 1 && end < to && tokens[end].text === ":=";
        const previous = tokens[at - 1];
        if (previous?.text === ".") return end;

        this.chain(parts, names, scope, isWalrus ? "write" : "reference", null);
        const isStoreName = !scope.local(parts[0]);
        const path = parts.join(".");
        if (
            call &&
            call.argument === 0 &&
            call.firstPath === null &&
            (at === from || previous?.text === "=") &&
            (end >= to || tokens[end].text === ",")
        ) {
            const target = this.keyOf(parts, scope);
            call.firstPath = parts.length === 1 ? this.ownerKey(target) : target;
        }

        if (end < to && tokens[end].text === "(") {
            const close = closing(tokens, end, to);
            const inner: Call = {
                key: this.keyOf(parts, scope),
                method: parts.length > 1 ? parts[parts.length - 1] : null,
                naming: isStoreName ? namingArgument(path) : undefined,
                firstPath: null,
                argument: 0,
                keyword: null,
            };
            this.group(tokens, end + 1, close, scope, inner);
            return this.results(tokens, close, to, scope, inner.key!);
        }
        return end;
    }

    // Attributes accessed on a call's return value.
    private results(tokens: Token[], close: number, to: number, scope: Scope, callee: string): number {
        const from = close + 2;
        const end = tokens[close + 1]?.text === "." ? nameEnd(tokens, from, to) : from;
        if (end <= from) return Math.min(to, close + 1);

        const names = tokens.slice(from, end).filter(isWord);
        return this.attributesAndCall(tokens, end, to, scope, `result:${callee}()`, names);
    }

    // Indexes `super()` and the attribute after it.
    private superCall(tokens: Token[], at: number, to: number, scope: Scope, owner: string): number {
        const close = closing(tokens, at + 1, to);
        this.group(tokens, at + 2, close, scope, null);
        const from = close + 2;
        const end = tokens[close + 1]?.text === "." ? nameEnd(tokens, from, to) : from;
        if (end <= from) return Math.min(to, close + 1);

        const names = tokens.slice(from, end).filter(isWord);
        return this.attributesAndCall(tokens, end, to, scope, `super:${owner}`, names);
    }

    // The attributes before `end`, and a call of the last.
    private attributesAndCall(tokens: Token[], end: number, to: number, scope: Scope, owner: string, names: Token[]): number {
        const parts = names.map(({ text }) => text);
        this.attributes(owner, parts, names, "reference", null);
        if (end >= to || tokens[end].text !== "(") return end;
        const close = closing(tokens, end, to);
        const key = `${owner}.${parts.join(".")}`;
        const call = { key, method: parts[parts.length - 1], naming: undefined, firstPath: null, argument: 0, keyword: null };
        this.group(tokens, end + 1, close, scope, call);
        return this.results(tokens, close, to, scope, key);
    }

    // Bracketed expression contents (may contain a comprehension)
    private group(tokens: Token[], from: number, to: number, scope: Scope, call: Call | null): void {
        let inner = scope;
        let firstFor = -1;
        const bound = new Set<number>();
        for (let at = from; at < to; at++) {
            const { text, kind } = tokens[at];
            if (kind === TokenKind.Operator && "([{".includes(text)) {
                at = closing(tokens, at, to);
            } else if (kind === TokenKind.Keyword && text === "for") {
                if (firstFor < 0) firstFor = at;
                if (inner === scope) inner = scope.child("function", { start: tokens[from].start, end: tokens[to - 1].end });
                for (const target of targets(tokens, at + 1, find(tokens, at + 1, to, "in"))) {
                    inner.bind(target.text);
                    bound.add(target.start);
                }
            }
        }
        const before = this.index.occurrences.length;
        if (inner !== scope && firstFor >= 0) {
            const firstIn = find(tokens, firstFor + 1, to, "in");
            if (firstIn < to) {
                let iterEnd = firstIn + 1;
                while (iterEnd < to) {
                    const { text, kind } = tokens[iterEnd];
                    if (kind === TokenKind.Operator && "([{".includes(text)) {
                        iterEnd = closing(tokens, iterEnd, to) + 1;
                        continue;
                    }
                    if (kind === TokenKind.Keyword && (text === "for" || text === "async" || text === "if")) break;
                    iterEnd++;
                }
                this.range(tokens, from, firstIn + 1, inner, call);
                // Python evaluates the outermost comprehension iterable in the enclosing scope.
                this.range(tokens, firstIn + 1, iterEnd, scope, null);
                this.range(tokens, iterEnd, to, inner, null);
            } else {
                this.range(tokens, from, to, inner, call);
            }
        } else {
            this.range(tokens, from, to, inner, call);
        }
        if (inner === scope) return;
        this.closeScope(inner);
        for (const occurrence of this.index.occurrences.slice(before)) if (bound.has(occurrence.start)) occurrence.role = "write";
    }

    private lambda(tokens: Token[], at: number, to: number, scope: Scope): number {
        const colon = find(tokens, at + 1, to, ":");
        let end = Math.min(to, find(tokens, colon + 1, to, ","));
        let depth = 0;
        for (let cursor = colon + 1; cursor < end; cursor++) {
            const { kind, text } = tokens[cursor];
            if (kind === TokenKind.Operator) {
                if ("([{".includes(text)) depth++;
                else if (")]}".includes(text)) depth--;
            } else if (depth === 0 && (text === "for" || text === "async")) {
                end = cursor;
                break;
            }
        }
        const inner = scope.child("function", { start: tokens[at].start, end: tokens[end - 1].end });
        this.parameters(tokens, at + 1, colon, scope, inner, null);
        this.range(tokens, colon + 1, end, inner, null);
        this.closeScope(inner);
        return end;
    }

    // Function parameters; default expressions evaluate in the outer scope.
    private parameters(tokens: Token[], from: number, to: number, outer: Scope, inner: Scope, callables: string[] | null): void {
        let at = from;
        while (at < to) {
            const end = find(tokens, at, to, ",");
            const name = at < end && tokens[at].kind === TokenKind.Operator ? at + 1 : at;
            if (name < end && isWord(tokens[name])) {
                const { text } = tokens[name];
                inner.bind(text, "parameter");
                this.add(tokens[name], inner.local(text)!.key, "definition", "parameter");
                for (const callable of callables ?? []) this.add(tokens[name], `${callable}:${text}`, "definition", "parameter");
                this.range(tokens, name + 1, end, outer, null);
                if (tokens[name + 1]?.text === ":") {
                    this.value(inner.local(text)!.key, tokens, name + 2, find(tokens, name + 2, end, "="), outer, true);
                }
            }
            at = end + 1;
        }
    }

    private string(token: Token, scope: Scope, call: Call | null): void {
        const contents = stringContents(this.source, token);
        if (contents.prefix.includes("f")) {
            if (token.literal?.isFormatted) {
                for (const rawField of token.literal.fields) {
                    const fieldTokens = rawField.filter(isCodeToken);
                    if (fieldTokens.length > 0) this.range(fieldTokens, 0, fieldTokens.length, scope, null);
                }
            }
            return;
        }

        const naming = call?.naming;
        if (call && naming && (call.keyword ? call.keyword === naming.keyword : call.argument === naming.index)) {
            const text = this.source.slice(contents.start, contents.end);
            if (/^[\w.]+$/.test(text) || (naming.target.endsWith("image") && /^[\w -]+$/.test(text))) {
                this.namedByString(text, contents.start, naming, scope, call);
                return;
            }
        }
        const isTextContext = this.interpolateStrings || (call?.key != null && TEXT_CALLS.has(call.key));
        if (isTextContext && !contents.prefix.includes("r") && !contents.prefix.includes("b")) this.text(contents, scope);
    }

    private namedByString(text: string, start: number, { target, writes }: NamingArgument, scope: Scope, call: Call): void {
        const span = { start, end: start + text.length };
        const role: Role = writes ? "write" : "reference";
        switch (target) {
            case "label":
            case "optional label":
                this.label(text, start, target === "label" ? "reference" : "optional");
                call.key = `label:${text}`;
                return;
            case "screen":
            case "optional screen":
                this.add(span, `screen:${text}`, target === "screen" ? "reference" : "optional", "screen");
                call.key = `screen:${text}`;
                return;
            case "variable":
                this.storePath(text, start, Scope.store(), role);
                return;
            case "screen variable": {
                const local = scope.local(text);
                if (local) this.add(span, local.key, role, local.kind);
                return;
            }
            case "field":
            case "optional field":
                if (call.firstPath)
                    this.add(
                        span,
                        `${call.firstPath}.${text}`.replace(/^store:(?:renpy\.)?store\./, "store:"),
                        target === "optional field" ? "optional" : role
                    );
                return;
            case "image":
                this.add(span, `image:${text}`, "optional", "image");
                return;
            case "define image":
                this.add(span, `image:${text}`, "definition", "image");
        }
    }

    private collectBindings(lines: IndexedLine[], scope: Scope): void {
        for (let index = 0; index < lines.length; index++) {
            const { tokens, indent, isHeader } = lines[index];
            const start = tokens[0]?.text === "async" ? 1 : 0;
            const first = tokens[start]?.text;
            if (first === "global" || first === "nonlocal") {
                for (const token of tokens.slice(1)) {
                    if (!isWord(token)) continue;
                    if (first === "global") scope.declareGlobal(token.text);
                    else scope.declareNonlocal(token.text);
                }
            }
            for (const { token, kind } of bindings(tokens, Boolean(isHeader))) scope.bind(token.text, kind);
            if (first === "def" || first === "class") {
                while (index + 1 < lines.length && lines[index + 1].indent > indent) index++;
            }
        }
    }

    private block(lines: IndexedLine[], scope: Scope, assignment: "definition" | "write"): void {
        let index = 0;
        let decorators: string[] = [];
        while (index < lines.length) {
            const line = lines[index++];
            const start = line.tokens[0]?.text === "async" ? 1 : 0;
            const first = line.tokens[start]?.text;
            if (first === "def" || first === "class") {
                const bodyStart = index;
                while (index < lines.length && lines[index].indent > line.indent) index++;
                const body = lines.slice(bodyStart, index);
                if (first === "def") this.functionDefinition(line.tokens, start, body, scope, decorators);
                else this.classDefinition(line.tokens, start, body, scope);
            } else {
                this.statement(line.tokens, scope, assignment, Boolean(line.isHeader));
            }
            decorators = first === "@" ? [...decorators, line.tokens[1]?.text ?? ""] : [];
        }
    }

    private functionDefinition(tokens: Token[], start: number, body: IndexedLine[], scope: Scope, decorators: string[]): void {
        const name = tokens[start + 1];
        let afterTypeParams = start + 2;
        const typeParamStart = tokens[afterTypeParams]?.text === "[" ? afterTypeParams : -1;
        const typeParamEnd = typeParamStart >= 0 ? closing(tokens, typeParamStart, tokens.length) : -1;
        if (typeParamEnd >= 0) afterTypeParams = typeParamEnd + 1;
        const open = find(tokens, afterTypeParams, tokens.length, "(");
        if (!isWord(name) || open >= tokens.length) return;
        const close = closing(tokens, open, tokens.length);
        this.bound(name, scope, "definition", "function");

        const callables: string[] = [];
        if (scope.kind === "class") {
            callables.push(`method:${name.text}`, `argument:member:${scope.name}.${name.text}`);
        } else {
            callables.push(`argument:${scope.local(name.text)?.key ?? scope.storeKey(name.text)}`);
        }

        const last = body[body.length - 1]?.tokens ?? tokens;
        const hasTypeParams = typeParamStart >= 0 && typeParamEnd > typeParamStart;
        const annotationScope = hasTypeParams
            ? scope.child("function", { start: tokens[typeParamStart].start, end: last[last.length - 1].end })
            : scope;
        if (hasTypeParams) {
            for (let at = typeParamStart + 1; at < typeParamEnd; at = find(tokens, at, typeParamEnd, ",") + 1) {
                const param = tokens[at]?.kind === TokenKind.Operator ? at + 1 : at;
                if (param < typeParamEnd && isWord(tokens[param])) {
                    annotationScope.bind(tokens[param].text, "parameter");
                    this.add(tokens[param], annotationScope.local(tokens[param].text)!.key, "definition", "parameter");
                    this.range(tokens, param + 1, find(tokens, param + 1, typeParamEnd, ","), annotationScope, null);
                }
            }
        }
        const inner = annotationScope.child("function", { start: tokens[open].start, end: last[last.length - 1].end });
        this.parameters(tokens, open + 1, close, annotationScope, inner, callables);
        const previousObject = this.activeObject;
        this.activeObject = null;
        if (scope.kind === "class" && !decorators.includes("staticmethod")) {
            const object = open + 1 < close ? inner.local(tokens[open + 1].text) : null;
            const declaration = this.index.classes.findLast(({ path }) => path === scope.name);
            if (object && declaration) {
                const isInstance = !decorators.includes("classmethod") && name.text !== "__new__";
                this.objects.set(object.key, declaration);
                this.activeObject = { declaration, isInitializer: name.text === "__init__" };
                this.index.values.push({ key: object.key, value: declaration.key, isCall: isInstance });
            }
        }
        this.range(tokens, close + 1, tokens.length, annotationScope, null);
        this.collectBindings(body, inner);
        this.block(body, inner, "write");
        this.activeObject = previousObject;
        this.closeScope(inner);
        if (annotationScope !== scope) this.closeScope(annotationScope);
    }

    private classDefinition(tokens: Token[], start: number, body: IndexedLine[], scope: Scope): void {
        const name = tokens[start + 1];
        if (!isWord(name)) return;
        this.bound(name, scope, "definition", "class");
        this.range(tokens, start + 2, tokens.length, scope, null);
        let basesStart = start + 2;
        if (tokens[basesStart]?.text === "[") basesStart = closing(tokens, basesStart, tokens.length) + 1;
        const key = scope.local(name.text)?.key ?? scope.storeKey(name.text);
        const path = classPath(key);
        const inner = scope.child("class", { start: name.start, end: name.end }, path);
        this.collectBindings(body, inner);
        this.index.classes.push({ key, path, bases: this.bases(tokens, basesStart, scope), members: new Set(inner.names.keys()), fields: new Set() });
        this.block(body, inner, "definition");
    }

    private bases(tokens: Token[], open: number, scope: Scope): string[] {
        if (tokens[open]?.text !== "(") return [];
        const close = closing(tokens, open, tokens.length);
        const bases: string[] = [];
        for (let at = open + 1; at < close; at = find(tokens, at, close, ",") + 1) {
            const end = nameEnd(tokens, at, close);
            const parts = tokens.slice(at, end).filter(isWord);
            const isBase = end > at && (end === close || tokens[end].text === ",");
            if (isBase)
                bases.push(
                    this.keyOf(
                        parts.map(({ text }) => text),
                        scope
                    )
                );
        }
        return bases;
    }

    private bound(token: Token, scope: Scope, role: Role, kind: SymbolKind): void {
        const local = scope.local(token.text);
        this.add(token, local?.key ?? scope.storeKey(token.text), role, kind);
    }

    private statement(tokens: Token[], scope: Scope, assignment: "definition" | "write", isHeader = false): void {
        const first = tokens[0]?.text;
        if (first === "import" || first === "from") {
            this.importStatement(tokens, scope, assignment);
            return;
        }

        if (first === "config" && tokens[1]?.text === "." && SCREEN_LISTS.has(tokens[2]?.text)) this.screenNames(tokens);

        const isAugmented = tokens.some((token) => token.kind === TokenKind.Operator && token.text !== "=" && ASSIGNMENT.test(token.text));
        const isDelete = first === "del";
        const role = isAugmented || isDelete ? "write" : assignment;
        const written = new Set(bindings(tokens, isHeader).map(({ token }) => token));
        const dotted = assignmentEnd(tokens);

        // Skip leading soft keywords (`match`, `case`, `type`) so they are not indexed as store references.
        const isSoftHeader =
            isHeader &&
            (first === "match" || first === "case") &&
            tokens.length > 1 &&
            !ASSIGNMENT.test(tokens[1].text) &&
            !".[".includes(tokens[1].text);
        const isTypeAlias = isTypeAliasStatement(tokens);
        const rangeStart = isSoftHeader || isTypeAlias ? 1 : 0;

        // Occurrences are emitted as references first, then upgraded.
        const before = this.index.occurrences.length;
        const assigned: Occurrence[] = [];
        this.range(tokens, rangeStart, tokens.length, scope, null);
        const starts = new Map([...written].map((token) => [token.start, token]));
        for (let index = before; index < this.index.occurrences.length; index++) {
            const occurrence: Occurrence = this.index.occurrences[index];
            if (starts.has(occurrence.start) && occurrence.role === "reference") {
                occurrence.role = occurrence.key.startsWith("local:") ? "write" : role;
                occurrence.kind ??= "variable";
            } else if (occurrence.role === "reference" && dotted.has(occurrence.end) && /^(?:store|local|member):/.test(occurrence.key)) {
                occurrence.role = occurrence.key.startsWith("store:") ? role : "write";
                occurrence.kind = "variable";
            } else {
                continue;
            }
            if (!isAugmented) assigned.push(occurrence);
        }
        if (isAugmented) return;

        // Any `self.x` assignment target declares an attribute, foremost in the initializer.
        if (this.activeObject) {
            for (const occurrence of assigned) {
                if (!occurrence.key.startsWith("member:")) continue;
                const field = attributeOf(occurrence.key, this.activeObject.declaration.path);
                if (!field) continue;
                this.activeObject.declaration.fields.add(field);
                if (this.activeObject.isInitializer) occurrence.role = "definition";
            }
        }
        this.assignedValues(tokens, assigned, scope);
    }

    // Notes the values of assignments, and annotated types.
    private assignedValues(tokens: Token[], assigned: Occurrence[], scope: Scope): void {
        const { length } = tokens;
        const colon = find(tokens, 0, length, ":");
        if (nameEnd(tokens, 0, length) === colon) {
            const end = find(tokens, colon, length, "=");
            for (const { key } of assigned) this.value(key, tokens, colon + 1, end, scope, true);
        }
        let last = find(tokens, 0, length, "=");
        for (let next = last; next < length; next = find(tokens, next + 1, length, "=")) last = next;
        // Tuple targets share one value, so skip non-single assignments.
        if (last >= length || find(tokens, 0, last, ",") < last) return;
        for (const { key } of assigned) this.value(key, tokens, last + 1, length, scope);
    }

    private importStatement(tokens: Token[], scope: Scope, assignment: "definition" | "write"): void {
        const importAt = find(tokens, 0, tokens.length, "import");
        const module = tokens
            .slice(1, importAt)
            .map((token) => token.text)
            .join("");
        const store = /^(?:renpy\.)?store(?:\.(.+))?$/.exec(module);

        for (const { name, path, target } of importedNames(tokens)) {
            const isRenamed = target !== name;
            let imported = isRenamed && importAt === 0 ? /^(?:renpy\.)?store\.(.+)$/.exec(path)?.[1] : undefined;
            if (store) {
                imported = store[1] ? `${store[1]}.${name.text}` : name.text;
                this.add(name, `store:${imported}`, "reference");
            }
            if (!imported) {
                const isEngineModule = !scope.local(target.text) && (target.text === "renpy" || target.text === "store");
                this.bound(target, scope, isEngineModule ? "optional" : assignment, "variable");
                continue;
            }
            const local = scope.local(target.text);
            const key = local?.key ?? scope.storeKey(target.text);
            this.index.aliases.push([key, `store:${imported}`]);
            if (isRenamed) this.add(target, key, "write");
        }
    }
}

interface IndexedLine extends PythonLine {
    isHeader?: boolean;
}

// Moves `if x: y` bodies onto lines of their own.
function splitInlineBlocks(lines: PythonLine[]): IndexedLine[] {
    return lines.flatMap(({ indent, tokens }) => {
        const result: IndexedLine[] = [];
        let rest = tokens;
        let depth = indent;
        while (rest.length > 0) {
            const semicolon = find(rest, 0, rest.length, ";");
            const isSoftMatch =
                (rest[0].text === "match" || rest[0].text === "case") &&
                (rest[1]?.text === ":" || rest[1]?.text === "=" || rest[1]?.text === "." || (rest[1]?.text === "(" && blockColon(rest) >= semicolon));
            const colon = COMPOUND.has(rest[0].text) && !isSoftMatch ? blockColon(rest) : rest.length;
            const end = Math.min(semicolon, colon);
            const isHeader = colon < semicolon;
            const isBlock = isHeader && colon + 1 < rest.length;
            result.push({ indent: depth, tokens: rest.slice(0, end), isHeader });
            rest = rest.slice(end + 1);
            if (isBlock) depth += 0.5;
        }
        return result.filter((line) => line.tokens.length > 0);
    });
}

function blockColon(tokens: Token[]): number {
    let from = 0;
    for (;;) {
        const colon = find(tokens, from, tokens.length, ":");
        const lambda = find(tokens, from, colon, "lambda");
        if (lambda >= colon) return colon;
        from = colon + 1;
    }
}

// Index of the bracket closing `open`, or `to`.
function closing(tokens: Token[], open: number, to: number): number {
    let depth = 0;
    for (let at = open; at < to; at++) {
        if (tokens[at].kind !== TokenKind.Operator) continue;
        if ("([{".includes(tokens[at].text)) depth++;
        else if (")]}".includes(tokens[at].text) && --depth === 0) return at;
    }
    return to;
}

// Index of `text` outside nested brackets, or `to`.
function find(tokens: Token[], from: number, to: number, text: string, skipBrackets = true): number {
    for (let at = from; at < to; at++) {
        if (tokens[at].text === text && tokens[at].kind !== TokenKind.String) return at;
        if (skipBrackets && tokens[at].kind === TokenKind.Operator && "([{".includes(tokens[at].text)) at = closing(tokens, at, to);
    }
    return Math.max(from, to);
}

// Plain names in an assignment target.
function targets(tokens: Token[], from: number, to: number): Token[] {
    const found: Token[] = [];
    let at = from;
    while (at < to) {
        const token = tokens[at];
        const next = tokens[at + 1]?.text;
        if (token.kind === TokenKind.Name) {
            const isPlain = tokens[at - 1]?.text !== "." && !(at + 1 < to && (next === "." || next === "[" || next === "("));
            if (isPlain) found.push(token);
        } else if (token.text === "[" || token.text === "(") {
            const previous = tokens[at - 1];
            const isAccess =
                at > from && (previous.kind !== TokenKind.Operator || ")]}".includes(previous.text)) && previous.kind !== TokenKind.Keyword;
            if (isAccess) at = closing(tokens, at, to);
        }
        at++;
    }
    return found;
}

// Exclusive token index past a dotted name starting at `at`
function nameEnd(tokens: Token[], at: number, to: number): number {
    const isName = (index: number) => index < to && tokens[index].kind === TokenKind.Name;
    if (!isName(at)) return at;
    let end = at + 1;
    while (end + 1 < to && tokens[end].text === "." && isName(end + 1)) end += 2;
    return end;
}

// Attribute that a key names directly on a class's object.
function attributeOf(key: string, path: string): string | null {
    const name = key.startsWith(`member:${path}.`) ? key.slice(path.length + 8) : "";
    return name && !name.includes(".") ? name : null;
}

// Names an import statement reads, and the ones it binds.
function importedNames(tokens: Token[]): { name: Token; path: string; target: Token }[] {
    const found: { name: Token; path: string; target: Token }[] = [];
    const names = tokens.slice(find(tokens, 0, tokens.length, "import") + 1).filter((token) => token.text !== "(" && token.text !== ")");
    let at = 0;
    while (at < names.length) {
        const end = find(names, at, names.length, ",");
        const as = find(names, at, end, "as");
        const name = names[at];
        const target = as < end ? names[as + 1] : name;
        const path = names.slice(at, Math.min(as, end)).map((token) => token.text);
        if (isWord(name) && isWord(target)) found.push({ name, path: path.join(""), target });
        at = end + 1;
    }
    return found;
}

// Names captured by a `case` pattern.
function patternNames(tokens: Token[]): Token[] {
    return tokens.filter(({ kind, text }, at) => {
        if (kind !== TokenKind.Name || text === "_") return false;
        const next = tokens[at + 1]?.text;
        return tokens[at - 1]?.text !== "." && next !== "." && next !== "(" && next !== "=";
    });
}

// Names a statement binds.
function bindings(tokens: Token[], isHeader = false): { token: Token; kind: SymbolKind }[] {
    const start = tokens[0]?.text === "async" ? 1 : 0;
    const first = tokens[start]?.text;
    const variables = (names: Token[]) => names.map((token) => ({ token, kind: "variable" as const }));
    const { length } = tokens;
    if (length === 0) return [];

    if (first === "def" || first === "class") {
        const name = tokens[start + 1];
        return isWord(name) ? [{ token: name, kind: first === "def" ? "function" : "class" }] : [];
    }
    if (first === "import" || first === "from") {
        return variables(importedNames(tokens).map(({ target }) => target));
    }
    if (first === "del") {
        return variables(targets(tokens, start + 1, length));
    }

    // Collect walrus bindings outside lambda bodies (which have their own scope).
    const found: Token[] = [];
    for (let at = 0; at + 1 < length; at++) {
        if (tokens[at].text === "lambda" && tokens[at].kind === TokenKind.Keyword) {
            const colon = find(tokens, at + 1, length, ":");
            if (colon >= length) break;
            let end = colon + 1;
            let depth = 0;
            for (; end < length; end++) {
                const { kind, text } = tokens[end];
                if (kind === TokenKind.Operator) {
                    if ("([{".includes(text)) depth++;
                    else if (")]}".includes(text)) {
                        if (depth === 0) break;
                        depth--;
                    } else if (text === "," && depth === 0) break;
                }
            }
            at = end;
            continue;
        }
        if (tokens[at + 1].text === ":=" && isWord(tokens[at])) found.push(tokens[at]);
    }
    if (first === "for") return variables([...found, ...targets(tokens, start + 1, find(tokens, start + 1, length, "in"))]);
    if (first === "with" || first === "except") {
        let scanFrom = start + 1;
        let scanTo = length;
        if (first === "with" && tokens[scanFrom]?.kind === TokenKind.Operator && tokens[scanFrom].text === "(") {
            scanTo = closing(tokens, scanFrom, length);
            scanFrom++;
        }
        for (let at = find(tokens, scanFrom, scanTo, "as"); at < scanTo; at = find(tokens, at + 1, scanTo, "as")) {
            found.push(...targets(tokens, at + 1, find(tokens, at + 1, scanTo, ",")));
        }
        return variables(found);
    }

    if (first === "case" && isHeader && length > 1 && !ASSIGNMENT.test(tokens[1].text) && !".[".includes(tokens[1].text)) {
        return variables([...found, ...patternNames(tokens.slice(1, find(tokens, 1, length, "if")))]);
    }

    if (isTypeAliasStatement(tokens)) {
        return variables([...found, tokens[1]]);
    }

    let from = 0;
    for (let at = 0; at < length; at++) {
        const { text, kind } = tokens[at];
        if (kind !== TokenKind.Operator) {
            if (text === "lambda") break;
        } else if ("([{".includes(text)) {
            at = closing(tokens, at, length);
        } else if (ASSIGNMENT.test(text) || (text === ":" && from === 0)) {
            found.push(...targets(tokens, from, at));
            if (text === ":") {
                const equals = find(tokens, at + 1, length, "=");
                at = equals;
            }
            from = at + 1;
        }
    }
    return variables(found);
}

// True for PEP 695 `type Alias = ...` or `type Alias[T] = ...` statements.
function isTypeAliasStatement(tokens: Token[]): boolean {
    if (tokens[0]?.kind !== TokenKind.Name || tokens[0].text !== "type") return false;
    if (tokens[1]?.kind !== TokenKind.Name) return false;
    let at = 2;
    if (tokens[at]?.kind === TokenKind.Operator && tokens[at].text === "[") at = closing(tokens, at, tokens.length) + 1;
    return tokens[at]?.kind === TokenKind.Operator && tokens[at].text === "=";
}

// End offsets of dotted assignment targets in a statement.
function assignmentEnd(tokens: Token[]): Set<number> {
    const ends = new Set<number>();
    const isAnnotated = tokens[nameEnd(tokens, 0, tokens.length)]?.text === ":";
    let pending: number[] = [];
    for (let at = 2; at + 1 < tokens.length; at++) {
        const { text, kind, end } = tokens[at];
        if ("([{".includes(text) && kind === TokenKind.Operator) {
            at = closing(tokens, at, tokens.length);
        } else if (isWord(tokens[at]) && tokens[at - 1].text === ".") {
            const next = tokens[at + 1].text;
            if (next === "," || next === "=" || ASSIGNMENT.test(next) || (next === ":" && isAnnotated)) pending.push(end);
        }
        if (ASSIGNMENT.test(tokens[at + 1]?.text ?? "") || (isAnnotated && tokens[at + 1]?.text === ":")) {
            pending.forEach((place) => ends.add(place));
            pending = [];
        }
    }
    return ends;
}
