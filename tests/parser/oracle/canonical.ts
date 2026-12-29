import {
    Arguments,
    AtlBlock,
    AtlStatement,
    Expression,
    ImageSpecifier,
    Name,
    Parameters,
    SayStatement,
    ScreenContents,
    ScreenNode,
    Statement,
    StringLiteral,
    TranslatedString,
} from "src/parser/ast";
import { Chunk, ScriptDocument } from "src/parser/document";
import { EngineVersion } from "src/parser/engine-version";

export type Row = unknown[];

/** Evaluates escape sequences for a Ren'Py string literal (used by parser tests and AST oracle). */
export function stringValue(source: string, literal: StringLiteral): string {
    const size = literal.triple ? 3 : 1;
    const from = literal.start + (literal.raw ? 1 : 0);
    const quote = source.slice(from, from + size);
    const body = source.slice(from + size, literal.end);
    const text = body.endsWith(quote) ? body.slice(0, -size) : body;
    if (literal.raw) return text;

    return text
        .replace(/\\\r?\n/g, "")
        .replace(/(?:\r?\n| )+/g, " ")
        .replace(/\\(?:u([0-9a-fA-F]{4})|([^]))/g, (_match, hex: string | undefined, char: string) => {
            if (hex) return String.fromCharCode(parseInt(hex, 16));
            if (char === "{" || char === "[" || char === "%") return char + char;
            return char === "n" ? "\n" : char;
        });
}

/** Serializes a parsed AST into the canonical row format emitted by `dump_ast.py`. */
export function canonicalRows(document: ScriptDocument, engine: EngineVersion): Row[] {
    const uncounted = engine.isBefore("8.6.0") ? uncountedNewlines(document.source) : [];
    const state = { monologue: "double", uncounted };
    return document.chunks.flatMap((chunk) => new ChunkRows(document, chunk, state).statements(chunk.statements));
}

class ChunkRows {
    private readonly source: string;

    constructor(
        private readonly document: ScriptDocument,
        private readonly chunk: Chunk,
        private readonly state: { monologue: string; uncounted: number[] }
    ) {
        this.source = document.source.slice(chunk.start, chunk.end);
    }

    statements(statements: Statement[]): Row[] {
        return statements.flatMap((statement) => this.statement(statement));
    }

    private line(offset: number): number {
        const start = offset + this.chunk.start;
        const { uncounted } = this.state;
        const skipped = uncounted.length > 0 ? uncounted.filter((newline) => newline < start).length : 0;
        return this.document.positionAt(start).line + 1 - skipped;
    }

    private text(span: Expression | null): string | null {
        return span && withoutComments(this.source.slice(span.start, span.end)).replace(/\\\r?\n|\s+/g, "");
    }

    private arguments(args: Arguments | null): Row[] | null {
        return args && args.items.map(({ star, name, value }) => [star + (name?.text ?? ""), this.text(value)]);
    }

    private statement(node: Statement): Row[] {
        const line = this.line(node.start);
        switch (node.kind) {
            case "error":
                return [["error", line]];
            case "label":
                return [["label", line, node.fullName, parameterNames(node.parameters), node.hide, this.statements(node.block)]];
            case "jump":
                return [["jump", line, node.fullName ?? this.text(node.expression), node.expression !== null]];
            case "call": {
                const call = ["call", line, node.fullName ?? this.text(node.expression), node.expression !== null, this.arguments(node.arguments)];
                const from = node.from ? [["label", line, node.from.text, null, false, []]] : [];
                return [call, ...from, ["pass", line]];
            }
            case "return":
                return [node.value ? ["return", line, this.text(node.value)] : ["return", line]];
            case "pass":
                return [["pass", line]];
            case "if":
                return [["if", line, node.branches.map((branch) => [this.text(branch.condition) ?? "True", this.statements(branch.block)])]];
            case "while":
                return [["while", line, this.text(node.condition), this.statements(node.block)]];
            case "menu": {
                const items = node.items.map((item) => [
                    stringValue(this.source, item.label),
                    this.text(item.condition) ?? "True",
                    this.arguments(item.arguments),
                    item.block && this.statements(item.block),
                ]);
                return [
                    ...(node.name ? [["label", line, node.fullName, null, false, []]] : []),
                    ...(node.say ? this.say(node.say) : []),
                    ["menu", line, this.arguments(node.arguments), this.text(node.set), this.text(node.with), items],
                ];
            }
            case "scene":
            case "show":
            case "hide": {
                const row = [node.kind, line, this.image(node.image), node.layer?.text ?? null, this.animation(node.atl)];
                return node.with ? [row, ["with", line, this.text(node.with)]] : [row];
            }
            case "show layer":
            case "camera":
                return [
                    [node.kind.replace(" ", ""), line, node.layer?.text ?? "master", node.at.map((at) => this.text(at)), this.animation(node.atl)],
                ];
            case "with":
                return [["with", line, this.text(node.value)]];
            case "image":
                return [["image", line, names(node.name), this.text(node.value), this.animation(node.atl)]];
            case "define":
                return [["define", line, ...variable(node.path), this.text(node.index), node.operator, this.text(node.value)]];
            case "default":
                return [["default", line, ...variable(node.path), this.text(node.value)]];
            case "transform":
                return [["transform", line, ...variable(node.path), parameterNames(node.parameters), this.animation(node.atl)]];
            case "python":
                return [["python", line, node.early, node.hide, storeName(node.store?.text), this.text(node.code)]];
            case "init": {
                const rows = this.statements(node.block);
                return rows.length === 1 && rows[0][1] === line ? rows : [["init", line, rows]];
            }
            case "style": {
                const properties = node.properties.map(({ name, value }) => [name.text, this.text(value)]);
                const { parent, take, variant } = node;
                const clauses = [parent?.text ?? null, node.clear, take?.text ?? null, this.text(variant), names(node.deleted)];
                return [["style", line, node.name?.text ?? null, ...clauses, properties]];
            }
            case "translate":
                return [["translate", line, language(node.language), node.identifier?.text ?? null, this.statements(node.block)]];
            case "translate strings":
                return [["init", line, node.strings.map((entry) => this.translatedString(entry, language(node.language)))]];
            case "say":
                return this.say(node);
            case "screen": {
                const { keywords, children } = this.contents(node.contents);
                return [["screen", line, node.name?.text ?? null, parameterNames(node.parameters), node.tag?.text ?? null, keywords, children]];
            }
            case "user":
                return [["user", line, node.name, this.statements(node.block), this.animation(node.atl)]];
            case "testcase":
            case "testsuite":
                return [["test", line]];
            case "directive":
                if (node.name === "rpy monologue") this.state.monologue = this.text(node.value) ?? "double";
                return [];
        }
    }

    private translatedString(entry: TranslatedString, target: string | null): Row {
        return ["translatestring", this.line(entry.old.start), target, this.line(entry.new?.start ?? entry.old.start)];
    }

    private say(node: SayStatement): Row[] {
        const single = !node.what.triple || this.state.monologue === "none";
        const what = single ? stringValue(this.source, node.what) : this.monologue(node);
        return [
            [
                "say",
                this.line(node.start),
                this.text(node.who),
                what,
                names(node.attributes),
                names(node.temporaryAttributes),
                this.arguments(node.arguments),
                this.text(node.with),
                node.identifier?.text ?? null,
            ],
        ];
    }

    /** The text of a one-paragraph monologue, or null. */
    private monologue(node: SayStatement): string | null {
        const from = node.what.start + (node.what.raw ? 1 : 0) + 3;
        const body = this.source.slice(from, node.what.end - 3).replace(/\r/g, "");
        const paragraphs = body.split(this.state.monologue === "single" ? /\n/ : /\n *\n\s*/).filter((paragraph) => paragraph.trim());
        return paragraphs.length === 1 ? stringValue(this.source, node.what).trim() : null;
    }

    private image(image: ImageSpecifier | null): Row | null {
        return (
            image && [
                image.expression ? null : names(image.name),
                this.text(image.expression),
                image.tag?.text ?? null,
                image.at.map((at) => this.text(at)),
                image.layer?.text ?? null,
                this.text(image.zorder),
                names(image.behind),
            ]
        );
    }

    private animation(block: AtlBlock | null): Row | null {
        if (!block) return null;
        const rows: Row[] = [];
        let mergeable: string | null = null;

        for (const statement of block.statements) {
            const row = this.motion(statement);
            const previous = rows[rows.length - 1];
            if (row && mergeable === row[0]) (previous[1] as Row).push(...(row[1] as Row));
            else if (row) rows.push(row);
            mergeable = row && ["child", "parallel", "choice", "on"].includes(row[0] as string) ? (row[0] as string) : null;
        }
        return [block.animation, rows];
    }

    private motion(node: AtlStatement): Row | null {
        switch (node.kind) {
            case "pass":
                return null;
            case "inherit":
                return ["inherit", names(node.properties)];
            case "block":
                return ["block", this.animation(node.block)];
            case "contains":
                return node.expression ? ["contains", this.text(node.expression)] : ["child", [this.animation(node.block)]];
            case "parallel":
                return ["parallel", [this.animation(node.block)]];
            case "choice":
                return ["choice", [[this.text(node.expression) ?? "1.0", this.animation(node.block)]]];
            case "on":
                return ["on", node.events.map((event) => [event.text, this.animation(node.block)])];
            case "repeat":
            case "time":
            case "function":
            case "event":
                return [node.kind, this.text(node.value)];
            case "motion": {
                const plain = node.properties.filter((property) => property.knots.length === 0);
                const splines = node.properties.filter((property) => property.knots.length > 0);
                return [
                    "motion",
                    node.warper?.text ?? null,
                    this.text(node.duration) ?? "0",
                    this.text(node.warpFunction),
                    plain.map(({ name, value }) => [name.text, this.text(value)]),
                    splines.map(({ name, value, knots }) => [name.text, [...knots, value].map((knot) => this.text(knot))]),
                    node.expressions.map((expression) => [this.text(expression.value), this.text(expression.with)]),
                    node.revolution?.text ?? null,
                    this.text(node.circles) ?? "0",
                ];
            }
        }
    }

    private contents(contents: ScreenContents): { keywords: Row[]; children: Row[]; atl: Row | null } {
        return {
            keywords: contents.keywords.map(({ name, value }) => [name.text, this.text(value)]),
            children: contents.children.filter((child) => child.kind !== "pass").map((child) => this.screenNode(child)),
            atl: this.animation(contents.atl),
        };
    }

    private screenNode(node: ScreenNode): Row {
        const line = this.line(node.start);
        const blockOf = (contents: ScreenContents): Row => {
            const { keywords, children, atl } = this.contents(contents);
            return [keywords, children, atl];
        };

        switch (node.kind) {
            case "displayable": {
                const positional = node.positional.map((value) => this.text(value));
                return ["displayable", line, node.name.text, positional, node.variable?.text ?? null, ...blockOf(node)];
            }
            case "if":
            case "showif":
                return [node.kind, line, node.branches.map((branch) => [this.text(branch.condition), ...blockOf(branch.contents)])];
            case "for": {
                const { keywords, children } = this.contents(node.contents);
                return ["for", line, this.text(node.target), this.text(node.index), this.text(node.iterable), keywords, children];
            }
            case "python":
                return ["python", line, this.text(node.code)];
            case "default":
                return ["default", line, node.name?.text ?? null, this.text(node.value)];
            case "use": {
                const target = node.target?.text ?? this.text(node.expression);
                const block = node.contents && blockOf(node.contents);
                return ["use", line, target, this.arguments(node.arguments), this.text(node.id), node.variable?.text ?? null, block];
            }
            default:
                return [node.kind, line];
        }
    }
}

function names(list: Name[]): string[] {
    return list.map((name) => name.text);
}

function parameterNames(parameters: Parameters | null): string[] | null {
    return parameters && parameters.items.map((parameter) => parameter.name.text);
}

function language(name: Name | null): string | null {
    return !name || name.text === "None" ? null : name.text;
}

function storeName(name: string | undefined): string {
    return name ? `store.${name}` : "store";
}

function variable(path: Name[]): [string, string | null] {
    const parts = names(path);
    const name = parts.pop() ?? null;
    return [storeName(parts.join(".") || undefined), name];
}

function withoutComments(source: string): string {
    if (!source.includes("#")) return source;
    let result = "";
    let from = 0;
    while (from < source.length) {
        const hash = commentStart(source, from);
        result += source.slice(from, hash);
        const newline = source.indexOf("\n", hash);
        from = newline < 0 ? source.length : newline;
    }
    return result;
}

/** Escaped newlines in strings, which Ren'Py 8.5 does not count. */
function uncountedNewlines(source: string): number[] {
    const found: number[] = [];
    if (!/\\\r?\n/.test(source)) return found;
    let at = 0;
    while (at < source.length) {
        if (source[at] === "#") {
            const newline = source.indexOf("\n", at);
            at = newline < 0 ? source.length : newline;
        } else if (`"'\``.includes(source[at])) {
            const end = stringEnd(source, at);
            for (const match of source.slice(at, end).matchAll(/\\\r?\n/g)) found.push(at + match.index);
            at = end;
        } else {
            at++;
        }
    }
    return found;
}

function commentStart(source: string, from: number): number {
    let at = from;
    while (at < source.length && source[at] !== "#") {
        if (source[at] === "\\") {
            at += 2;
        } else if (`"'\``.includes(source[at])) {
            at = stringEnd(source, at);
        } else {
            at++;
        }
    }
    return Math.min(at, source.length);
}

function stringEnd(source: string, start: number): number {
    const quote = source[start];
    const triple = source.startsWith(quote.repeat(3), start);
    const close = triple ? quote.repeat(3) : quote;
    let at = start + close.length;
    while (at < source.length && !source.startsWith(close, at)) at += source[at] === "\\" ? 2 : 1;
    return Math.min(at + close.length, source.length);
}
