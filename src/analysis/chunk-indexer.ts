import {
    Arguments,
    AtlBlock,
    Expression,
    ImageSpecifier,
    MenuStatement,
    Name,
    Parameters,
    SayStatement,
    ScreenContents,
    ScreenDisplayable,
    ScreenNode,
    ScreenStatement,
    Span,
    Statement,
    StringLiteral,
    StyleStatement,
    UserStatement,
} from "src/parser/ast";
import { layeredImageTag, parseLayeredImage } from "src/parser/layered-image";
import { findMatchingBracket, stringContents, Token, tokenize, TokenKind } from "src/parser/python/tokenizer";

import { ChunkIndex, Role, SymbolKind } from "./occurrence";
import { PythonIndexer } from "./python-indexer";
import { Scope } from "./scope";

const CHARACTER = /^(?:(?:renpy\.)?store\.)?(?:ADV|NVL|Dynamic)?Character\b/;
const TRANSLATION_ID = /_[0-9a-f]{8}(?:_\d+)?$/;
// Pattern for speaker identifiers resolved directly by Ren'Py.
const SPEAKER = /^[a-zA-Z_\u00a0-\ufffd][0-9a-zA-Z_\u00a0-\ufffd]*\s*$/;
const CONDITION_LINE = /^[ ]*(?:el)?if[ ]+(.+):[ ]*(?:#.*)?\r?$/gm;
const TEXT_DISPLAYABLES = new Set(["text", "textbutton", "label"]);
const TEXT_PROPERTIES = new Set(["tooltip", "alt"]);

const NONE: ReadonlySet<string> = new Set();

export function indexChunk(source: string, statements: Statement[], interpolatesFields: boolean, isRenPython = false): ChunkIndex {
    const index: ChunkIndex = {
        occurrences: [],
        scopes: [],
        aliases: [],
        classes: [],
        values: [],
        assigned: NONE,
        python: [],
        translations: [],
        dialogue: [],
        conditionalLabels: new Set(),
        hasDynamicImages: false,
    };
    new ChunkIndexer(source, index, interpolatesFields, isRenPython).statements(statements, false);
    const hasDynamicImages = index.python.some(({ start, end }) => hasDynamicImageCall(source, start, end));
    const assigned = index.occurrences.filter(({ key, role }) => key.startsWith("store:") && role === "write");
    index.hasDynamicImages = hasDynamicImages;
    if (assigned.length > 0) index.assigned = new Set(assigned.map(({ key }) => key));
    return index;
}

function isStaticImageNameTokens(source: string, tokens: readonly Token[], from: number, to: number): boolean {
    if (from >= to) return true;
    const first = tokens[from];
    const last = tokens[to - 1];
    // Unwrap a single outer tuple or list of static string literals: renpy.image(("eileen", "happy"), d).
    if (
        (first.kind === TokenKind.Operator && first.text === "(" && last.kind === TokenKind.Operator && last.text === ")") ||
        (first.kind === TokenKind.Operator && first.text === "[" && last.kind === TokenKind.Operator && last.text === "]")
    ) {
        if (findMatchingBracket(tokens, from) === to - 1) {
            return isStaticImageNameList(source, tokens, from + 1, to - 1);
        }
    }
    return isStaticStringSequence(source, tokens, from, to);
}

function isStaticImageNameList(source: string, tokens: readonly Token[], from: number, to: number): boolean {
    let elemStart = from;
    let hasElement = false;
    for (let i = from; i <= to; i++) {
        if (i === to || (tokens[i].kind === TokenKind.Operator && tokens[i].text === ",")) {
            if (i > elemStart) {
                hasElement = true;
                if (!isStaticStringSequence(source, tokens, elemStart, i)) return false;
            }
            elemStart = i + 1;
        }
    }
    return hasElement;
}

function isStaticStringSequence(source: string, tokens: readonly Token[], from: number, to: number): boolean {
    if (from >= to) return false;
    for (let i = from; i < to; i++) {
        const token = tokens[i];
        if (token.kind !== TokenKind.String) return false;
        if (stringContents(source, token).prefix.includes("f")) return false;
    }
    return true;
}

function hasDynamicImageCall(source: string, start: number, end: number): boolean {
    if (!source.slice(start, end).includes("renpy.image")) return false;
    const tokens = tokenize(source, { start, end }, false, true);
    for (let i = 0; i + 4 < tokens.length; i++) {
        if (
            tokens[i].kind !== TokenKind.Name ||
            tokens[i].text !== "renpy" ||
            tokens[i + 1].text !== "." ||
            tokens[i + 2].kind !== TokenKind.Name ||
            tokens[i + 2].text !== "image" ||
            tokens[i + 3].text !== "("
        ) {
            continue;
        }
        const closeIdx = findMatchingBracket(tokens, i + 3);
        const endIdx = closeIdx >= 0 ? closeIdx : tokens.length;
        // Split top-level arguments to locate either `name=...` or the first positional argument.
        let depth = 0;
        let argStart = i + 4;
        let firstArg: [number, number] | null = null;
        let nameArg: [number, number] | null = null;
        for (let j = i + 4; j <= endIdx; j++) {
            const tok = tokens[j];
            const isEnd = j === endIdx || (depth === 0 && tok.kind === TokenKind.Operator && tok.text === ",");
            if (isEnd) {
                // Skip leading/trailing newlines inside the argument span.
                let a = argStart;
                let b = j;
                while (a < b && tokens[a].kind === TokenKind.Newline) a++;
                while (b > a && tokens[b - 1].kind === TokenKind.Newline) b--;
                if (a < b) {
                    if (a + 2 <= b && tokens[a].kind === TokenKind.Name && tokens[a + 1].kind === TokenKind.Operator && tokens[a + 1].text === "=") {
                        if (tokens[a].text === "name") nameArg = [a + 2, b];
                    } else if (!firstArg) {
                        firstArg = [a, b];
                    }
                }
                argStart = j + 1;
                continue;
            }
            if (tok.kind === TokenKind.Operator) {
                if ("([{".includes(tok.text)) depth++;
                else if (")]}".includes(tok.text)) depth = Math.max(0, depth - 1);
            }
        }
        const target = nameArg ?? firstArg;
        if (target && !isStaticImageNameTokens(source, tokens, target[0], target[1])) {
            return true;
        }
    }
    return false;
}

class ChunkIndexer {
    private readonly python: PythonIndexer;
    private readonly store = Scope.store();
    private isTranslation = false;

    constructor(
        private readonly source: string,
        private readonly index: ChunkIndex,
        interpolatesFields: boolean,
        private readonly isRenPython: boolean
    ) {
        this.python = new PythonIndexer(source, index, interpolatesFields);
    }

    statements(statements: Statement[], isInit: boolean): void {
        for (const statement of statements) this.statement(statement, isInit);
    }

    private statement(node: Statement, isInit: boolean): void {
        const { python, store } = this;
        switch (node.kind) {
            case "error":
                this.statements(node.block, isInit);
                return;
            case "label":
                this.label(node.name, node.fullName, "definition");
                if (node.parameters && node.fullName) this.storeParameters(node.parameters, `argument:label:${node.fullName}`);
                this.statements(node.block, false);
                return;
            case "jump":
                this.label(node.target, node.fullName, "reference");
                python.expression(node.expression, store);
                return;
            case "call":
                this.label(node.target, node.fullName, "reference");
                python.expression(node.expression, store);
                this.arguments(node.arguments, store, node.fullName && `argument:label:${node.fullName}`);
                this.label(node.from, node.from?.text ?? null, "definition");
                return;
            case "return":
            case "with":
                python.expression(node.value, store);
                return;
            case "if":
                for (const branch of node.branches) {
                    python.expression(branch.condition, store);
                    const before = this.index.occurrences.length;
                    this.statements(branch.block, isInit);
                    if (node.compileTime) this.markConditional(before);
                }
                return;
            case "while":
                python.expression(node.condition, store);
                this.statements(node.block, isInit);
                return;
            case "menu":
                this.menu(node);
                return;
            case "scene":
            case "show":
            case "hide":
                this.image(node.image, node.kind === "hide" ? "optional" : "reference");
                python.expression(node.with, store);
                this.atl(node.atl, store);
                return;
            case "show layer":
            case "camera":
                node.at.forEach((at) => python.expression(at, store));
                this.atl(node.atl, store);
                return;
            case "image":
                this.imageName(node.name, "definition");
                python.expression(node.value, store);
                this.atl(node.atl, store);
                return;
            case "define":
            case "default": {
                this.path(node.path, node.index || node.operator !== "=" ? "write" : "definition", this.valueKind(node.value));
                const pathParts = node.path[0]?.text === "store" && node.path.length > 1 ? node.path.slice(1) : node.path;
                if (pathParts[0]?.text === "config") python.screenList(pathParts[1]?.text ?? "", node.value);
                python.expression(node.index, store);
                python.expression(node.value, store);
                if (!node.index && node.operator === "=") {
                    const path = node.path.map((part) => part.text).join(".");
                    python.assigned(`store:${path.replace(/^store\./, "")}`, node.value, store);
                }
                return;
            }
            case "transform": {
                this.path(node.path, "definition", "transform");
                const scope = store.child("function", node);
                const key = node.path
                    .map((part) => part.text)
                    .join(".")
                    .replace(/^store\./, "");
                this.localParameters(node.parameters, store, scope, `argument:store:${key}`);
                this.atl(node.atl, scope);
                python.closeScope(scope);
                return;
            }
            case "python": {
                const role = isInit || node.early || this.isRenPython ? "definition" : "write";
                const base = node.store ? Scope.store(node.store.text) : store;
                if (!node.hide || !node.code) {
                    python.code(node.code, base, role);
                    return;
                }
                const scope = base.child("function", node.code);
                python.collect(node.code, scope);
                python.code(node.code, scope, role, "hide");
                python.closeScope(scope);
                return;
            }
            case "init":
                this.statements(node.block, true);
                return;
            case "style":
                this.style(node);
                return;
            case "translate": {
                if (node.identifier && TRANSLATION_ID.test(node.identifier.text)) {
                    const { start, text } = node.identifier;
                    const label = text.replace(TRANSLATION_ID, "");
                    this.index.translations.push({ start, end: start + label.length, text: label });
                }
                const wasTranslation = this.isTranslation;
                this.isTranslation = true;
                this.statements(node.block, isInit);
                this.isTranslation = wasTranslation;
                return;
            }
            case "translate strings":
                for (const { old, new: translated } of node.strings) {
                    python.expression(old, store);
                    python.expression(translated, store);
                }
                return;
            case "say":
                this.say(node);
                return;
            case "screen":
                this.screen(node);
                return;
            case "user":
                this.user(node, isInit);
                return;
            default:
        }
    }

    private label(name: Name | null, fullName: string | null, role: Role): void {
        if (!name || !fullName) return;
        if (!name.text.startsWith(".")) {
            if (name.end - name.start === name.text.length) this.python.label(fullName, name.start, role);
            else this.python.add({ start: name.start, end: name.end }, `label:${fullName}`, role, "label");
            return;
        }
        this.python.add({ start: name.start + 1, end: name.end }, `label:${fullName}`, role, "label");
    }

    private markConditional(from: number): void {
        for (const { key, role } of this.index.occurrences.slice(from)) {
            if (role === "definition" && key.startsWith("label:")) this.index.conditionalLabels.add(key);
        }
    }

    private path(path: Name[], role: Role, kind: SymbolKind): void {
        const first = path[0]?.text === "store" && path.length > 1 ? 1 : 0;
        for (let index = first; index < path.length; index++) {
            const isLast = index === path.length - 1;
            const key = path
                .slice(first, index + 1)
                .map((part) => part.text)
                .join(".");
            this.python.add(path[index], `store:${key}`, isLast ? role : "qualifier", isLast ? kind : null);
        }
    }

    private valueKind(value: Expression | null): SymbolKind {
        return value && CHARACTER.test(this.source.slice(value.start, value.end).trimStart()) ? "character" : "variable";
    }

    private arguments(args: Arguments | null, scope: Scope, callable: string | null): void {
        for (const { name, value } of args?.items ?? []) {
            if (name && callable) this.python.add(name, `${callable}:${name.text}`, "reference", "parameter");
            this.python.expression(value, scope);
        }
    }

    // Label parameters behave as store variables during execution.
    private storeParameters(parameters: Parameters, callable: string): void {
        for (const { name, default: value } of parameters.items) {
            this.python.add(name, `store:${name.text}`, "definition", "parameter");
            this.python.add(name, `${callable}:${name.text}`, "definition", "parameter");
            this.python.expression(value, this.store);
        }
    }

    private localParameters(parameters: Parameters | null, outer: Scope, scope: Scope, callable: string): void {
        for (const { name, default: value } of parameters?.items ?? []) {
            scope.bind(name.text, "parameter");
            this.python.add(name, scope.local(name.text)!.key, "definition", "parameter");
            this.python.add(name, `${callable}:${name.text}`, "definition", "parameter");
            this.python.expression(value, outer);
        }
    }

    private text(literal: StringLiteral | null, scope: Scope): void {
        if (literal && !literal.raw) this.python.text(literal, scope);
    }

    private say(node: SayStatement): void {
        if (!this.isTranslation) this.index.dialogue.push(node);
        if (node.who && SPEAKER.test(this.source.slice(node.who.start, node.who.end))) this.python.names(node.who, this.store);
        else this.python.expression(node.who, this.store);
        this.text(node.what, this.store);
        this.arguments(node.arguments, this.store, null);
        this.python.expression(node.with, this.store);
    }

    private menu(node: MenuStatement): void {
        const { python, store } = this;
        this.label(node.name, node.fullName, "definition");
        this.arguments(node.arguments, store, null);
        python.expression(node.set, store);
        python.expression(node.with, store);
        if (node.say) this.say(node.say);
        for (const item of node.items) {
            this.text(item.label, store);
            this.arguments(item.arguments, store, null);
            python.expression(item.condition, store);
            if (item.block) this.statements(item.block, false);
        }
    }

    private imageName(name: Name[], role: Role): void {
        if (name.length === 0) return;
        const span = { start: name[0].start, end: name[name.length - 1].end };
        this.python.add(span, `image:${name.map((part) => part.text).join(" ")}`, role, "image");
    }

    private image(image: ImageSpecifier | null, role: Role): void {
        if (!image) return;
        const { python, store } = this;
        if (!image.expression) this.imageName(image.name, role);
        python.expression(image.expression, store);
        image.at.forEach((at) => python.expression(at, store));
        python.expression(image.zorder, store);
    }

    private style(node: StyleStatement): void {
        const add = (name: Name | null, role: Role) => name && this.python.add(name, `style:${name.text}`, role, "style");
        add(node.name, "definition");
        add(node.parent, "optional");
        add(node.take, "optional");
        this.python.expression(node.variant, this.store);
        node.properties.forEach(({ value }) => this.python.expression(value, this.store));
    }

    private atl(block: AtlBlock | null, scope: Scope): void {
        const { python } = this;
        for (const node of block?.statements ?? []) {
            switch (node.kind) {
                case "motion":
                    python.expression(node.warpFunction, scope);
                    python.expression(node.duration, scope);
                    python.expression(node.circles, scope);
                    for (const { value, knots } of node.properties) [value, ...knots].forEach((span) => python.expression(span, scope));
                    for (const expression of node.expressions) {
                        python.expression(expression.value, scope);
                        python.expression(expression.with, scope);
                    }
                    break;
                case "on":
                    this.atl(node.block, scope);
                    break;
                case "block":
                case "contains":
                case "parallel":
                case "choice":
                    python.expression(node.expression, scope);
                    this.atl(node.block, scope);
                    break;
                case "repeat":
                case "time":
                case "function":
                    python.expression(node.value, scope);
                    break;
                default:
            }
        }
    }

    private user(node: UserStatement, isInit: boolean): void {
        const { python, store } = this;
        if (node.screen) {
            const { name, expression, arguments: args, zorder, with: transition } = node.screen;
            if (name) python.add(name, `screen:${name.text}`, node.name === "hide screen" ? "optional" : "reference", "screen");
            python.expression(expression, store);
            this.arguments(args, store, name && `argument:screen:${name.text}`);
            python.expression(zorder, store);
            python.expression(transition, store);
        } else if (node.name === "layeredimage") {
            const tag = layeredImageTag(this.source, node.rest);
            if (tag) python.add({ start: tag.start, end: tag.end }, `image:${tag.text}`, "definition", "image");
        } else {
            python.names(node.rest, store);
        }
        this.statements(node.block, isInit);
        this.atl(node.atl, store);
        if (node.rawBlock) {
            if (node.name === "layeredimage") {
                for (const condition of parseLayeredImage("", this.source, node.rawBlock).conditions) {
                    this.python.names(condition, this.store);
                }
            } else {
                this.rawConditions(node.rawBlock);
            }
        }
    }

    // Conditions inside a block with unknown syntax.
    private rawConditions(block: Span): void {
        const text = this.source.slice(block.start, block.end);
        for (const match of text.matchAll(CONDITION_LINE)) {
            const start = block.start + match.index + match[0].indexOf(match[1]);
            this.python.names({ start, end: start + match[1].length }, this.store);
        }
    }

    private screen(node: ScreenStatement): void {
        const scope = this.store.child("function", node);
        this.localParameters(node.parameters, this.store, scope, `argument:screen:${node.name?.text ?? ""}`);
        this.collectScreen(node.contents, scope);
        if (node.name) this.python.add(node.name, `screen:${node.name.text}`, "definition", "screen");
        this.screenContents(node.contents, scope, null);
        this.python.closeScope(scope);
    }

    // Declares what the statements in a screen assign.
    private collectScreen(contents: ScreenContents, scope: Scope): void {
        if (contents.variable) scope.bind(contents.variable.text);
        for (const node of contents.children) {
            switch (node.kind) {
                case "displayable":
                    this.collectScreen(node, scope);
                    break;
                case "if":
                case "showif":
                    node.branches.forEach((branch) => this.collectScreen(branch.contents, scope));
                    break;
                case "for":
                    for (const name of this.targetNames(node.target)) scope.bind(name.text);
                    this.collectScreen(node.contents, scope);
                    break;
                case "python":
                    this.python.collect(node.code, scope);
                    break;
                case "default":
                    if (node.name) scope.bind(node.name.text);
                    break;
                case "use":
                    if (node.variable) scope.bind(node.variable.text);
                    if (node.contents) this.collectScreen(node.contents, scope);
                    break;
                default:
            }
        }
    }

    private targetNames(target: Span | null): Name[] {
        if (!target) return [];
        const text = this.source.slice(target.start, target.end);
        return [...text.matchAll(/[^\s(),[\]*]+/g)].map((match) => {
            const start = target.start + match.index;
            return { start, end: start + match[0].length, text: match[0] };
        });
    }

    private bound(name: Name | null, scope: Scope, role: Role): void {
        const local = name && scope.local(name.text);
        if (local) this.python.add(name, local.key, role, local.kind);
    }

    private screenContents(contents: ScreenContents, scope: Scope, owner: ScreenDisplayable | null): void {
        this.bound(contents.variable, scope, "definition");
        for (const { name, value } of contents.keywords) {
            if (name.text === "style" || name.text.endsWith("_style")) this.styleName(value);
            if (owner) this.python.add(name, `argument:screen:${owner.name.text}:${name.text}`, "optional", "parameter");
            this.python.expression(value, scope, TEXT_PROPERTIES.has(name.text));
        }
        this.atl(contents.atl, scope);
        contents.children.forEach((child) => this.screenNode(child, scope));
    }

    private styleName(value: Expression): void {
        const match = /^(["'])(\w+)\1$/.exec(this.source.slice(value.start, value.end));
        if (match) this.python.add({ start: value.start + 1, end: value.end - 1 }, `style:${match[2]}`, "optional", "style");
    }

    private screenNode(node: ScreenNode, scope: Scope): void {
        const { python } = this;
        switch (node.kind) {
            case "displayable":
                node.positional.forEach((value, position) => {
                    if (node.name.text === "add" && position === 0) this.addedImage(value);
                    python.expression(value, scope, position === 0 && TEXT_DISPLAYABLES.has(node.name.text));
                });
                this.screenContents(node, scope, node);
                return;
            case "if":
            case "showif":
                for (const branch of node.branches) {
                    python.expression(branch.condition, scope);
                    this.screenContents(branch.contents, scope, null);
                }
                return;
            case "for":
                this.targetNames(node.target).forEach((name) => this.bound(name, scope, "definition"));
                python.expression(node.iterable, scope);
                python.expression(node.index, scope);
                this.screenContents(node.contents, scope, null);
                return;
            case "python":
                python.code(node.code, scope, "write");
                return;
            case "default":
                this.bound(node.name, scope, "definition");
                python.expression(node.value, scope);
                if (node.name && scope.local(node.name.text)) python.assigned(scope.local(node.name.text)!.key, node.value, scope);
                return;
            case "use":
                if (node.target) python.add(node.target, `screen:${node.target.text}`, "reference", "screen");
                python.expression(node.expression, scope);
                this.arguments(node.arguments, scope, node.target && `argument:screen:${node.target.text}`);
                python.expression(node.id, scope);
                this.bound(node.variable, scope, "definition");
                if (node.contents) this.screenContents(node.contents, scope, null);
                return;
            default:
        }
    }

    private addedImage(value: Expression): void {
        const match = /^(["'])([\w -]+)\1$/.exec(this.source.slice(value.start, value.end));
        if (match) this.python.add({ start: value.start + 1, end: value.end - 1 }, `image:${match[2]}`, "optional", "image");
    }
}
