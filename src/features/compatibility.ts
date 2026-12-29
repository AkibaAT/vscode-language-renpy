import { Problem, Project, rangeOf, Script } from "src/analysis/project";
import {
    AtlBlock,
    AtlMotion,
    Expression,
    ImageSpecifier,
    Name,
    Parameters,
    SayStatement,
    ScreenContents,
    ScreenDisplayable,
    ScreenNode,
    Span,
    Statement,
} from "src/parser/ast";
import { Chunk } from "src/parser/document";
import {
    addedTextTags,
    atlPropertySince,
    displayablePropertySince,
    displayableSince,
    stylePropertySince,
    SYNTAX_SINCE,
    textTagSince,
} from "src/parser/engine-additions";
import { EngineVersion } from "src/parser/engine-version";
import { conflictingStyle, conflictingTransform, engineDisplayable, styleConflictSince } from "src/parser/grammar";
import { parseLayeredImage } from "src/parser/layered-image";
import { stringContents, tokenize, TokenKind } from "src/parser/python/tokenizer";
import { StatementRegistry } from "src/parser/statement-registry";
import { walk } from "src/parser/walk";

import { maskComments } from "./source-context";

// Version-gated language or API feature.
interface Feature extends Span {
    /** First release that accepts it, unless every one does. */
    since?: string;
    /** First release that rejects it. */
    until?: string;
    /** Human-readable noun phrase for diagnostic messages. */
    subject: string;
    /** Replaces the message about releases. */
    message?: string;
    code?: Problem["code"];
    textTag?: string;
    /** Set when the engine only rejects it under some condition. */
    rule?: Rule;
}

type Rule = "monologue" | "monologue-single" | "translate None" | "positional-only" | "conflict" | "late property";

function monologueMode({ document }: Script, at: number): string {
    let mode = "double";
    for (const chunk of document.chunks) {
        if (chunk.start > at) break;
        for (const node of chunk.statements) {
            if (chunk.start + node.start > at) break;
            if (node.kind === "directive" && node.name === "rpy monologue" && node.value !== null) {
                mode = document.source.slice(chunk.start + node.value.start, chunk.start + node.value.end).trim();
            }
        }
    }
    return mode;
}

// True if project config relaxes this compatibility check.
const EXCEPTIONS: Record<Rule, (project: Project, script: Script, at: number) => boolean> = {
    monologue: (_project, script, at) => monologueMode(script, at) === "none",
    "monologue-single": (_project, script, at) => monologueMode(script, at) !== "single",
    "translate None": ({ config, buildVersion }) => buildVersion !== null || config.afterLoading("check_translate_none") === "False",
    "positional-only": ({ config }) => config.afterLoading("atl_pos_only") === "True",
    conflict: ({ config }) => config.afterLoading("check_conflicting_properties") !== "True",
    "late property": ({ config, buildVersion }, { path }, at) =>
        config.whileReading("keyword_after_python", path, at) === "True" || (buildVersion?.isBefore("7.2.3") ?? false),
};

type Optional<T> = T | null | undefined;

// Keywords disallowed as identifiers before Ren'Py 8.3.
const RESERVED = new Set("at behind call expression hide image init jump menu onlayer python scene show transform zorder".split(" "));
const TEXT_TAG = new RegExp(`(?<!\\{)(?:\\{\\{)*\\{(${addedTextTags.join("|")})(?=[=:}])`, "g");
const TEXT_DISPLAYABLES = new Set(["text", "label", "textbutton"]);
const CONSTANT_KEYWORDS = new Set(["True", "False", "None", "and", "or", "not", "if", "else", "is", "in"]);

const cache = new WeakMap<Statement[], { registryVersion: number; labelBefore: string | null; features: Feature[] }>();

/** Reports compatibility diagnostics against the project's target Ren'Py version. */
export function versionProblems(project: Project, script: Script): Problem[] {
    const { engineVersion, registry } = project;
    const problems: Problem[] = [];
    const report = (feature: Feature, offset: number) => {
        const message = rejection(feature, engineVersion);
        // Without a known engine, the newest one is only a guess.
        const severity = engineVersion || feature.message ? "error" : "warning";
        if (message) problems.push({ ...rangeOf(script, offset, feature), message, severity, code: feature.code ?? "engine-version" });
    };

    if (script.path.endsWith("_ren.py")) report({ start: 0, end: 0, since: "8.1.0", subject: "A script in a _ren.py file" }, 0);
    let customTags: Set<string> | null = null;
    const exceptions = new Map<Rule, boolean>();
    const isAllowed = (rule: Rule, at: number) => {
        if (rule === "monologue" || rule === "monologue-single" || rule === "late property") return EXCEPTIONS[rule](project, script, at);
        const known = exceptions.get(rule) ?? EXCEPTIONS[rule](project, script, at);
        exceptions.set(rule, known);
        return known;
    };
    for (const chunk of script.document.chunks) {
        for (const feature of featuresOf(registry, script, chunk)) {
            if (feature.textTag && (customTags ??= customTextTags(project)).has(feature.textTag)) continue;
            if (feature.rule && isAllowed(feature.rule, chunk.start + feature.start)) continue;
            report(feature, chunk.start);
        }
    }
    return problems;
}

function rejection({ since, until, subject, message }: Feature, current: EngineVersion | null): string | null {
    if (since && current?.isBefore(since)) {
        return `${subject} needs Ren'Py ${current.upgradeTo(since)} or newer. This project uses ${current}.`;
    }
    if (!until || current?.isBefore(until)) return null;
    return message ?? `Ren'Py ${current?.upgradeTo(until) ?? until} and newer reject ${subject}.`;
}

function customTextTags(project: Project): Set<string> {
    const found = new Set<string>();
    for (const { document } of project.allScripts) {
        if (!document.source.includes("custom_text_tags")) continue;
        for (const match of maskComments(document.source).matchAll(/custom_text_tags\s*\[\s*["'](\w+)/g)) found.add(match[1]);
    }
    return found;
}

function featuresOf(registry: StatementRegistry, script: Script, chunk: Chunk): Feature[] {
    let entry = cache.get(chunk.statements);
    if (!entry || entry.registryVersion !== registry.version || entry.labelBefore !== chunk.labelBefore) {
        entry = {
            registryVersion: registry.version,
            labelBefore: chunk.labelBefore,
            features: new Finder(registry, script.document.source.slice(chunk.start, chunk.end), chunk.labelBefore).run(chunk.statements),
        };
        cache.set(chunk.statements, entry);
    }
    return entry.features;
}

class Finder {
    private readonly found: Feature[] = [];

    constructor(
        private readonly registry: StatementRegistry,
        private readonly source: string,
        private label: string | null
    ) {}

    run(statements: Statement[]): Feature[] {
        walk(statements, (node) => this.statement(node));
        return this.found;
    }

    private add(span: Optional<Span>, since: string | undefined, subject: string): void {
        if (span && since) this.found.push({ start: span.start, end: span.end, since, subject });
    }

    private addRemoved(span: Optional<Span>, until: string, subject: string, options: Partial<Feature> = {}): void {
        if (span) this.found.push({ start: span.start, end: span.end, until, subject, ...options });
    }

    private statement(node: Statement): void {
        switch (node.kind) {
            case "label":
                this.declare(node.name);
                this.parameters(node.parameters);
                break;
            case "menu":
                this.declare(node.name);
                this.operands([node.set, node.with]);
                node.items.forEach(({ label }) => this.text(label));
                break;
            case "call":
                this.names([node.target]);
                this.operands([node.expression]);
                this.declare(node.from, false);
                break;
            case "jump":
                this.names([node.target]);
                this.operands([node.expression]);
                break;
            case "if":
                if (node.compileTime) this.add({ start: node.start, end: node.start + 2 }, "8.1.0", "The IF statement");
                break;
            case "directive":
                this.directive(node.name, node.value);
                break;
            case "scene":
            case "show":
            case "hide":
                this.image(node.image);
                this.names([node.layer]);
                this.operands([node.with]);
                this.atl(node.atl);
                break;
            case "show layer":
            case "camera":
                this.names([node.layer]);
                this.operands(node.at);
                this.atl(node.atl);
                break;
            case "with":
                this.operands([node.value]);
                break;
            case "image":
                this.names(node.name);
                this.atl(node.atl);
                break;
            case "transform":
                if (node.path.length > 1) this.add(node.path[0], "8.1.0", "A transform in a named store");
                this.names(node.path);
                this.parameters(node.parameters);
                this.requiredKeywords(node.parameters);
                this.positionalOnly(node.parameters);
                this.atl(node.atl);
                break;
            case "python":
                this.names([node.store]);
                break;
            case "say":
                this.say(node);
                break;
            case "style":
                for (const { name, value } of node.properties) {
                    this.add(name, stylePropertySince(name.text), `The style property '${name.text}'`);
                    this.operands([value]);
                }
                this.operands([node.variant]);
                break;
            case "translate":
                this.names([node.language]);
                if (node.language?.text === "None") {
                    const subject = "a block of translate None unless config.check_translate_none is False";
                    this.addRemoved(node.identifier, "8.1.0", subject, { rule: "translate None" });
                }
                break;
            case "translate strings":
                this.names([node.language]);
                node.strings.forEach((entry) => this.text(entry.new));
                break;
            case "testsuite":
                this.add({ start: node.start, end: node.start + "testsuite".length }, SYNTAX_SINCE.testsuite, "The testsuite statement");
                break;
            case "screen":
                this.parameters(node.parameters);
                this.add(node.docstring, "8.4.0", "A docstring in a screen");
                this.contents(node.contents, "screen");
                break;
            case "user":
                this.userStatement(node);
                break;
        }
    }

    private userStatement(node: Extract<Statement, { kind: "user" }>): void {
        this.atl(node.atl);
        if (node.screen) {
            const { name, expression, tag, layer, zorder } = node.screen;
            this.names([name, tag, layer]);
            this.operands([expression, zorder, node.screen.with]);
            this.add(layer, "8.1.0", `The onlayer clause of ${node.name}`);
            this.add(zorder, "8.1.0", `The zorder clause of ${node.name}`);
            this.add(tag, "8.1.0", `The as clause of ${node.name}`);
        }
        if (node.name === "window auto" && this.slice(node.rest).trim()) this.add(node.rest, "8.3.0", "A value after window auto");
        if (node.name === "layeredimage" && node.rawBlock) this.layeredImage(node.rawBlock);
    }

    private directive(name: string, value: Expression | null): void {
        const text = value ? this.slice(value) : "";
        if (name === "rpy monologue" && text === "none") this.add(value, "8.1.0", "The none mode of rpy monologue");
        if (name === "rpy python" && text !== "3") this.add(value, "8.2.0", `The statement rpy python ${text}`);
    }

    private layeredImage(block: Span): void {
        const { whenClauses, atTransforms, imageBlocks, passes, nestedIfs } = parseLayeredImage("", this.source, block).compatibility;
        whenClauses.forEach((span) => this.add(span, "8.4.0", "The when clause of a layered image"));
        atTransforms.forEach((span) => this.add(span, "8.4.0", "An at transform block in a layered image"));
        imageBlocks.forEach((span) => this.add(span, "8.4.0", "An image block in a layered image"));
        passes.forEach((span) => this.add(span, "8.2.0", "The pass statement in a layered image"));
        nestedIfs.forEach((span) => this.add(span, "8.6.0", "A nested if in a layered image"));
    }

    private say(node: SayStatement): void {
        this.names([...node.attributes, ...node.temporaryAttributes, node.identifier]);
        this.operands([node.with]);
        if (node.what.triple) this.nestedQuotes(node.what);
        if (node.what.triple && node.identifier) {
            const inner = this.slice(node.what)
                .replace(/^[bBurfBURF]+/, "")
                .slice(3, -3);
            if (/\S\s*\n[ \t\r]*\n\s*\S/.test(inner)) {
                this.addRemoved(node.identifier, "8.3.4", "the id clause of a monologue", { rule: "monologue" });
            } else if (/\S[^\n]*\n[^\n]*\S/.test(inner)) {
                this.addRemoved(node.identifier, "8.3.4", "the id clause of a monologue", { rule: "monologue-single" });
            }
        }
        this.text(node.what);
    }

    private image(image: ImageSpecifier | null): void {
        if (!image) return;
        this.names([...image.name, image.tag, image.layer, ...image.behind]);
        this.operands([image.expression, image.zorder, ...image.at]);
    }

    private declare(name: Name | null, enter = true): void {
        this.names([name]);
        if (!name || name.text.startsWith(".")) return;
        const [label, local] = name.text.split(".");
        if (local && label !== this.label) this.add(name, "8.5.0", "A local label outside its global label");
        if (enter && !label.startsWith("_call_")) this.label = label;
    }

    private names(names: Optional<Name>[]): void {
        for (const name of names) {
            const word = name?.text.split(".").find((part) => RESERVED.has(part));
            if (word) this.add(name, "8.3.0", `Using '${word}' as a name`);
        }
    }

    private parameters(parameters: Parameters | null): void {
        this.names(parameters?.items.map(({ name }) => name) ?? []);
    }

    private requiredKeywords(parameters: Parameters | null): void {
        if (!parameters) return;
        const star = /[(,]\s*\*\s*,/.exec(this.slice(parameters));
        if (!star) return;
        const from = parameters.start + star.index;
        const required = parameters.items.find((item) => item.name.start > from && !item.star && !item.default);
        this.addRemoved(required?.name, "8.2.0", "a transform parameter that must be given by name");
    }

    private positionalOnly(parameters: Parameters | null): void {
        if (!parameters || !/,\s*\/\s*[,)]/.test(this.slice(parameters))) return;
        const subject = "a positional-only transform parameter unless python early sets config.atl_pos_only to True";
        this.addRemoved(parameters.items[0]?.name, "8.2.0", subject, { rule: "positional-only" });
    }

    private conflict(name: Name, other: string, since: string): void {
        const message = other === name.text ? `The property '${other}' appears more than once.` : `'${name.text}' conflicts with '${other}'.`;
        this.addRemoved(name, since, "", { message, code: "property-conflict", rule: "conflict" });
    }

    // Checks expressions that Ren'Py reads itself.
    private operands(expressions: Optional<Expression>[]): void {
        for (const expression of expressions) if (expression) this.operand(expression);
    }

    private operand({ start, end }: Expression): void {
        const tokens = tokenize(this.source, { start, end }, true, true);
        let depth = 0;
        let afterDot = false;
        for (const token of tokens) {
            if (token.kind === TokenKind.End) break;
            if (token.kind === TokenKind.String) {
                if (depth === 0) {
                    const raw = this.slice(token).replace(/^[bBurfBURF]+/, "");
                    if (raw.startsWith('"""') || raw.startsWith("'''")) this.nestedQuotes(token);
                }
                afterDot = false;
            } else if (token.kind === TokenKind.Name || token.kind === TokenKind.Keyword) {
                if (depth === 0 && !afterDot) this.names([{ start: token.start, end: token.end, text: token.text }]);
                afterDot = false;
            } else if (token.kind === TokenKind.Operator) {
                if ("([{".includes(token.text)) depth++;
                else if (")]}".includes(token.text)) depth = Math.max(0, depth - 1);
                else if (depth === 0 && (token.text === "@" || token.text === ":=")) {
                    this.add(token, "8.2.0", `The operator ${token.text} here`);
                }
                afterDot = token.text === ".";
            } else {
                afterDot = false;
            }
        }
    }

    private nestedQuotes({ start, end }: Span): void {
        const text = this.slice({ start, end }).replace(/^[bBurfBURF]+/, "");
        const isNested = text.slice(3, -3).replace(/\\./gs, "").includes(text[0]);
        if (isNested) this.add({ start, end }, "8.1.0", "A quote inside a triple-quoted string of the same kind");
    }

    private text(span: Span | null): void {
        if (!span) return;
        for (const match of this.slice(span).matchAll(TEXT_TAG)) {
            const [, name] = match;
            const start = span.start + match.index + match[0].length - name.length;
            this.found.push({ start, end: start + name.length, since: textTagSince(name)!, subject: `The text tag '${name}'`, textTag: name });
        }
    }

    private textInExpression(span: Expression): void {
        const tokens = tokenize(this.source, span, true, true);
        for (const token of tokens) {
            if (token.kind === TokenKind.End) break;
            if (token.kind !== TokenKind.String) continue;
            if (token.literal?.isFormatted) continue;
            const contents = stringContents(this.source, token);
            this.text({ start: contents.start, end: contents.end });
        }
    }

    private atl(block: AtlBlock | null): void {
        for (const node of block?.statements ?? []) {
            switch (node.kind) {
                case "motion":
                    this.motion(node);
                    break;
                case "on":
                    this.atl(node.block);
                    break;
                case "inherit":
                    this.add({ start: node.start, end: node.start + "inherit".length }, SYNTAX_SINCE.atlInherit, "The inherit statement");
                    break;
                case "block":
                case "contains":
                case "parallel":
                case "choice":
                    this.operands([node.expression]);
                    this.atl(node.block);
                    break;
                case "event":
                    break;
                default:
                    this.operands([node.value]);
            }
        }
    }

    private motion(node: AtlMotion): void {
        const { warpFunction, duration, circles } = node;
        this.operands([warpFunction, duration, circles]);
        if (warpFunction && duration && /^\s*:/.test(this.source.slice(duration.end))) {
            this.add({ start: node.start, end: node.start + "warp".length }, "8.2.2", "A block after warp");
        }
        const earlier: string[] = [];
        for (const { name, value, knots } of node.properties) {
            if (knots.length === 0) {
                const other = conflictingTransform(name.text, earlier);
                if (other) this.conflict(name, other, "8.1.0");
                earlier.push(name.text);
            }
            this.add(name, atlPropertySince(name.text), `The transform property '${name.text}'`);
            this.operands([value, ...knots]);
        }
        for (const { value, with: transition } of node.expressions) this.operands([value, transition]);
    }

    private contents(contents: ScreenContents | null, owner: string): void {
        if (!contents) return;
        const python = contents.children.find(hasPython);
        const earlier: string[] = [];
        for (const { name, value } of contents.keywords) {
            const other = conflictingStyle(name.text, earlier);
            if (other && other !== name.text) this.conflict(name, other, styleConflictSince(name.text, other));
            earlier.push(name.text);
            if (python && python.start < name.start && value && !isConstant(this.slice(value))) {
                const message = `'${name.text}' needs a constant value here, because it comes after Python code.`;
                this.addRemoved(name, "7.3.0", "", { message, code: "late-property", rule: "late property" });
            }
            this.add(name, displayablePropertySince(owner, name.text), `The property '${name.text}' of ${owner}`);
            this.operands([value]);
        }
        this.atl(contents.atl);
        contents.children.forEach((child) => this.screenNode(child, owner));
    }

    private screenNode(node: ScreenNode, owner: string): void {
        switch (node.kind) {
            case "displayable":
                this.displayable(node);
                break;
            case "if":
            case "showif":
                node.branches.forEach((branch) => this.contents(branch.contents, owner));
                break;
            case "for":
                this.forTarget(node.target);
                this.contents(node.contents, owner);
                break;
            case "use":
                this.operands([node.expression, node.id]);
                this.add(node.variable, "8.4.0", "The as clause of use");
                this.contents(node.contents, "use");
                break;
            case "break":
            case "continue":
                this.add(node, SYNTAX_SINCE.screenLoopControl, `The ${node.kind} statement in a screen`);
                break;
        }
    }

    private displayable(node: ScreenDisplayable): void {
        const { name, positional, atl } = node;
        const isEngine = this.registry.displayable(name.text) === engineDisplayable(name.text);
        const since = isEngine ? displayableSince(name.text) : undefined;
        this.add(name, since, `The ${name.text} statement`);
        this.operands(positional);
        if (TEXT_DISPLAYABLES.has(name.text)) positional.forEach((value) => this.textInExpression(value));
        if (atl && node.atlOnHeader) {
            this.add(name, "8.1.0", `An at transform block on the line of ${name.text}`);
        } else if (atl) {
            const property = node.keywords.find((keyword) => keyword.name.text === "at");
            this.add(property?.name, "8.1.0", "The at property next to an at transform block");
        }
        // A displayable from the game has properties of its own.
        this.contents(node, isEngine ? name.text : "");
    }

    private forTarget(target: Expression | null): void {
        if (!target) return;
        for (const match of this.slice(target).matchAll(/\w+/g)) {
            const start = target.start + match.index;
            this.names([{ start, end: start + match[0].length, text: match[0] }]);
        }
    }

    private slice({ start, end }: Span): string {
        return this.source.slice(start, end);
    }
}

// True if this screen node is parsed as Python code.
function hasPython(node: ScreenNode): boolean {
    switch (node.kind) {
        case "python":
        case "default":
            return true;
        case "displayable":
            return node.children.some(hasPython);
        case "if":
        case "showif":
            return node.branches.some(({ contents }) => contents.children.some(hasPython));
        case "for":
            return node.contents.children.some(hasPython);
        default:
            return false;
    }
}

// Returns true for constant expressions referencing no names or formatted fields.
function isConstant(code: string): boolean {
    const tokens = tokenize(code, { start: 0, end: code.length }, true, true);
    let afterDot = false;
    for (const token of tokens) {
        if (token.kind === TokenKind.End) break;
        if (token.kind === TokenKind.Name) return false;
        if (token.kind === TokenKind.Keyword && !CONSTANT_KEYWORDS.has(token.text)) return false;
        if (token.kind === TokenKind.String && token.literal?.isFormatted && token.literal.fields.length > 0) return false;
        if (afterDot) return false;
        afterDot = token.kind === TokenKind.Operator && token.text === ".";
    }
    return true;
}
