import { Expression, Name, ScreenContents, ScreenDisplayable, ScreenNode, ScreenStatement } from "./ast";
import { blockEnd, parseAtl } from "./atl-parser";
import { DisplayableGrammar, screenKeywords, styleProperties } from "./grammar";
import { Lexer } from "./lexer";
import { StatementRegistry } from "./statement-registry";

// Allowed child forms for a screen statement.
interface Container {
    name: string;
    keywords: ReadonlySet<string> | null;
    takesChildren: boolean;
    takesVariable: boolean;
    isLoop: boolean;
}

interface ContentOptions {
    /** Everything after `has` belongs to the statement it introduces. */
    layout?: boolean;
    blockOnly?: boolean;
    canHas?: boolean;
    screen?: ScreenStatement;
}

const CONTROL_STATEMENTS = new Set(["$", "python", "default", "for", "if", "pass", "showif", "transclude", "use"]);
const COMMON_DISPLAYABLE_KEYWORDS = new Set([
    "action",
    "alt",
    "alternate",
    "as",
    "at",
    "default",
    "focus",
    "hovered",
    "id",
    "key_events",
    "keysym",
    "properties",
    "selected",
    "sensitive",
    "style",
    "style_group",
    "style_prefix",
    "style_suffix",
    "tooltip",
    "unhovered",
]);
const NO_KEYWORDS: ReadonlySet<string> = new Set();

const SCREEN: Container = { name: "screen", keywords: screenKeywords, takesChildren: true, takesVariable: false, isLoop: false };
const SHOWIF: Container = { name: "showif", keywords: NO_KEYWORDS, takesChildren: true, takesVariable: false, isLoop: false };
const FOR: Container = { name: "for", keywords: NO_KEYWORDS, takesChildren: true, takesVariable: false, isLoop: true };
const USE: Container = {
    name: "use",
    keywords: new Set(["style_prefix", "style_group"]),
    takesChildren: true,
    takesVariable: false,
    isLoop: false,
};

export class ScreenParser {
    constructor(private readonly registry: StatementRegistry) {}

    /** Parses after the `screen` keyword. */
    parse(lexer: Lexer, start: number): ScreenStatement {
        lexer.integer();
        lexer.expectBlock("screen");
        const screen: ScreenStatement = {
            kind: "screen",
            start,
            end: blockEnd(lexer),
            name: lexer.require(lexer.word(), "a screen name"),
            parameters: lexer.parameters(),
            tag: null,
            docstring: null,
            contents: newContents(),
        };
        this.parseContents(lexer, SCREEN, screen.contents, { screen });
        return screen;
    }

    private parseContents(header: Lexer, container: Container, target: ScreenContents, options: ContentOptions): void {
        const seen = new Set<string>();
        let hasBlock = options.blockOnly ?? false;

        if (options.blockOnly) {
            header.expectEol();
            header.expectBlock(container.name);
        } else {
            while (!header.hasFailed) {
                if (header.match(":")) {
                    header.expectEol();
                    header.expectBlock(container.name);
                    hasBlock = true;
                    break;
                }
                if (header.eol()) {
                    if (!target.atl) header.expectNoBlock(container.name);
                    break;
                }
                this.parseKeyword(header, container, target, options, seen, true);
            }
        }

        const lexers: Lexer[] = [];
        if (hasBlock) lexers.push(header.child());
        else if (header.hasFailed && !target.atl) lexers.push(header.child([]));
        if (options.layout) lexers.push(header);

        for (const lexer of lexers) {
            while (lexer.advance()) this.parseLine(lexer, container, target, options, seen);
        }
    }

    private parseLine(lexer: Lexer, container: Container, target: ScreenContents, options: ContentOptions, seen: Set<string>): void {
        const canDocstring = options.screen && !options.screen.docstring && target.children.length === 0 && target.keywords.length === 0;
        const docstring = canDocstring ? readDocstring(lexer) : null;
        if (docstring) {
            options.screen!.docstring = docstring;
            return;
        }

        if (lexer.keyword("has")) {
            if (!options.canHas) lexer.fail("The has statement is not allowed here.");
            const child = this.parseChild(lexer, container, true);
            if (child) target.children.push(child);
            else lexer.fail("The has statement expects a displayable that takes children.");
            return;
        }

        const child = this.parseChild(lexer, container, false);
        if (child) {
            target.children.push(child);
            return;
        }

        while (!lexer.hasFailed && !lexer.eol()) this.parseKeyword(lexer, container, target, options, seen, false);
    }

    private parseKeyword(
        lexer: Lexer,
        container: Container,
        target: ScreenContents,
        options: ContentOptions,
        seen: Set<string>,
        firstLine: boolean
    ): void {
        const name = lexer.word();
        if (!name) {
            lexer.fail("Expected a property or a child statement.");
            return;
        }

        if (options.screen && name.text === "tag") {
            if (options.screen.tag) lexer.fail("The tag property appears more than once.", "syntax", name);
            options.screen.tag = lexer.require(lexer.word(), "a tag name");
            return;
        }

        if (container.takesVariable && name.text === "as") {
            if (target.variable) lexer.fail("The as clause appears more than once.", "syntax", name);
            target.variable = lexer.require(lexer.word(), "a variable name");
            return;
        }

        if (container.keywords && !container.keywords.has(name.text)) {
            lexer.fail(`'${name.text}' is not a property or child of the ${container.name} statement.`, "unknown-property", name);
            this.recoverBlock(lexer, name, target);
            return;
        }

        if (name.text === "at") {
            const before = lexer.pos;
            if (lexer.keyword("transform") && lexer.match(":")) {
                if (target.atl) lexer.fail("An 'at transform' block was already given.");
                lexer.expectEol();
                lexer.expectBlock("at transform", "empty-atl");
                target.atl = parseAtl(lexer, this.registry);
                if (firstLine) target.atlOnHeader = true;
                return;
            }
            lexer.pos = before;
            if (target.atl) lexer.fail("The 'at' property must come before the 'at transform' block.", "syntax", name);
        }

        if (seen.has(name.text)) lexer.fail(`The property '${name.text}' appears more than once.`, "syntax", name);
        seen.add(name.text);

        const value = lexer.simpleExpression({ comma: true });
        if (!value) {
            lexer.fail(`The property '${name.text}' needs a value.`, "syntax", name);
            return;
        }
        target.keywords.push({ name, value });
        if (!firstLine) lexer.expectNoBlock(name.text);
    }

    // Preserves nested statements under an unrecognized screen statement.
    private recoverBlock(lexer: Lexer, name: Name, target: ScreenContents): void {
        if (lexer.line.children.length === 0) return;
        const node: ScreenDisplayable = { kind: "displayable", start: name.start, end: blockEnd(lexer), name, positional: [], ...newContents() };
        const container = containerFor(name.text, { positional: null, takesChildren: true, takesOneChild: false, keywords: null });
        const lexerInside = lexer.child([]);
        const seen = new Set<string>();
        while (lexerInside.advance()) this.parseLine(lexerInside, container, node, { canHas: true }, seen);
        target.children.push(node);
    }

    private parseChild(lexer: Lexer, container: Container, layout: boolean): ScreenNode | null {
        lexer.skipSpace();
        const start = lexer.pos;
        const word = lexer.match("$") ? { start, end: lexer.pos, text: "$" } : lexer.word();
        const grammar = word ? this.registry.displayable(word.text) : undefined;
        const isLoopControl = container.isLoop && (word?.text === "break" || word?.text === "continue");
        const isAllowed = container.takesChildren || word?.text === "if" || word?.text === "pass";

        if (!word || (!isLoopControl && !(isAllowed && (grammar || CONTROL_STATEMENTS.has(word.text))))) {
            lexer.pos = start;
            return null;
        }

        if (grammar) return this.parseDisplayable(lexer, word, grammar, layout);
        if (layout) lexer.fail(`The ${word.text} statement cannot be used with has.`, "syntax", word);
        return this.parseControl(lexer, word, container);
    }

    private parseDisplayable(lexer: Lexer, name: Name, grammar: DisplayableGrammar, layout: boolean): ScreenDisplayable {
        const { line } = lexer;
        const node: ScreenDisplayable = { kind: "displayable", start: name.start, end: blockEnd(lexer), name, positional: [], ...newContents() };

        while (grammar.positional === null || node.positional.length < grammar.positional) {
            const before = lexer.pos;
            const word = lexer.word();
            const isKeywordStart =
                word !== null &&
                (word.text === "arguments" ||
                    (grammar.positional === null && (styleProperties.has(word.text) || COMMON_DISPLAYABLE_KEYWORDS.has(word.text))));
            if (isKeywordStart && !lexer.eol() && !lexer.match(":")) {
                lexer.pos = before;
                break;
            }
            lexer.pos = before;
            const value = lexer.simpleExpression();
            if (!value) break;
            node.positional.push(value);
            if (grammar.positional === null) break;
        }

        const missing = grammar.positional !== null && node.positional.length < grammar.positional;
        const headerIssues = lexer.issues.length;
        this.parseContents(lexer, containerFor(name.text, grammar), node, { layout, canHas: grammar.takesOneChild });

        const hasArguments = node.keywords.some((keyword) => keyword.name.text === "arguments");
        if (missing && !hasArguments && lexer.issues.length === headerIssues) {
            const message = `The ${name.text} statement expects ${grammar.positional} positional arguments, got ${node.positional.length}.`;
            lexer.issues.push({ start: name.start, end: line.end, message, code: "syntax" });
        }
        return node;
    }

    private parseControl(lexer: Lexer, word: Name, container: Container): ScreenNode {
        const { start } = word;
        switch (word.text) {
            case "if":
            case "showif":
                return this.parseIf(lexer, word.text, start, word.text === "if" ? container : SHOWIF);
            case "for":
                return this.parseFor(lexer, start);
            case "use":
                return this.parseUse(lexer, start);
            case "$": {
                const code = lexer.require(lexer.rest(), "Python code");
                lexer.expectNoBlock("one-line python");
                return { kind: "python", start, end: lexer.pos, oneLine: true, code };
            }
            case "python": {
                lexer.requireText(":");
                lexer.expectEol();
                lexer.expectBlock("python");
                return { kind: "python", start, end: blockEnd(lexer), oneLine: false, code: blockSpan(lexer) };
            }
            case "default": {
                const name = lexer.require(lexer.word(), "a variable name");
                lexer.requireText("=");
                const value = lexer.require(lexer.rest(), "an expression");
                lexer.expectNoBlock("default");
                return { kind: "default", start, end: lexer.pos, name, value };
            }
            default:
                lexer.expectEol();
                if (word.text !== "transclude") lexer.expectNoBlock(word.text);
                return { kind: word.text as "transclude" | "break" | "continue" | "pass", start, end: lexer.pos };
        }
    }

    private parseIf(lexer: Lexer, kind: "if" | "showif", start: number, container: Container): ScreenNode {
        const node: ScreenNode = { kind, start, end: start, branches: [] };
        let keyword: string | null = kind;
        let branchStart = start;

        while (keyword) {
            const condition: Expression | null = keyword === "else" ? null : lexer.condition();
            lexer.requireText(":");
            const contents = newContents();
            this.parseContents(lexer, container, contents, { blockOnly: true });
            node.end = blockEnd(lexer);
            node.branches.push({ start: branchStart, end: node.end, condition, contents });
            keyword = keyword === "else" ? null : lexer.advanceTo(["elif", "else"]);
            branchStart = lexer.line.start;
        }
        return node;
    }

    private parseFor(lexer: Lexer, start: number): ScreenNode {
        lexer.skipSpace();
        const targetStart = lexer.pos;
        this.parsePattern(lexer);
        const target = lexer.pos > targetStart ? { start: targetStart, end: lexer.pos } : lexer.fail("Expected a variable or a tuple pattern.");
        const index = lexer.keyword("index") ? lexer.require(lexer.simpleExpression({ operator: false }), "an expression") : null;
        if (!lexer.keyword("in")) lexer.fail("Expected 'in'.");
        const iterable = lexer.condition();
        lexer.requireText(":");
        const contents = newContents();
        this.parseContents(lexer, FOR, contents, { blockOnly: true });
        return { kind: "for", start, end: blockEnd(lexer), target, index, iterable, contents };
    }

    private parsePattern(lexer: Lexer): void {
        do {
            if (lexer.match("(")) {
                this.parsePattern(lexer);
                if (!lexer.requireText(")")) return;
            } else if (!lexer.name()) {
                return;
            }
        } while (lexer.match(","));
    }

    private parseUse(lexer: Lexer, start: number): ScreenNode {
        let target: Name | null = null;
        let expression: Expression | null = null;
        if (lexer.keyword("expression")) {
            expression = lexer.require(lexer.simpleExpression(), "an expression");
            lexer.keyword("pass");
        } else {
            target = lexer.require(lexer.word(), "a screen name");
        }

        const args = lexer.arguments();
        let id: Expression | null = null;
        let variable: Name | null = null;
        for (;;) {
            if (!id && lexer.keyword("id")) id = lexer.require(lexer.simpleExpression(), "an expression");
            else if (!variable && lexer.keyword("as")) variable = lexer.require(lexer.word(), "a variable name");
            else break;
        }

        let contents: ScreenContents | null = null;
        if (lexer.match(":")) {
            contents = newContents();
            this.parseContents(lexer, USE, contents, { blockOnly: true, canHas: true });
        } else {
            lexer.expectEol();
            lexer.expectNoBlock("use");
        }
        return { kind: "use", start, end: blockEnd(lexer), target, expression, arguments: args, id, variable, contents };
    }
}

export function blockSpan(lexer: Lexer): Expression | null {
    const first = lexer.line.children[0];
    return first ? { start: first.start, end: blockEnd(lexer) } : null;
}

function newContents(): ScreenContents {
    return { keywords: [], children: [], atl: null, variable: null };
}

function containerFor(name: string, grammar: DisplayableGrammar): Container {
    return { name, keywords: grammar.keywords, takesChildren: grammar.takesChildren, takesVariable: true, isLoop: false };
}

function readDocstring(lexer: Lexer): Expression | null {
    const start = lexer.pos;
    const literal = lexer.string();
    if (literal && lexer.eol()) {
        lexer.expectNoBlock("docstring");
        return literal;
    }
    lexer.pos = start;
    return null;
}
