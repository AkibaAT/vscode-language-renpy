import {
    Arguments,
    ConditionalBranch,
    Expression,
    ImageCommand,
    ImageSpecifier,
    Issue,
    MenuStatement,
    Name,
    SayStatement,
    ScreenReference,
    Statement,
    StringLiteral,
    StyleStatement,
    TranslatedString,
    UserStatement,
} from "./ast";
import { blockEnd, parseAtl } from "./atl-parser";
import { styleProperties } from "./grammar";
import { Lexer } from "./lexer";
import { LogicalLine } from "./logical-lines";
import { blockSpan, ScreenParser } from "./screen-parser";
import { RegisteredStatement, StatementRegistry } from "./statement-registry";

type StatementParser = (lexer: Lexer, start: number) => Statement;

/** Parses Ren'Py script statements following `renpy.parser` semantics. */
export class ScriptParser {
    private readonly screens: ScreenParser;
    private readonly statements: Map<string, StatementParser>;

    // `globalLabel` is the enclosing label for local names like `.next`.
    constructor(
        private readonly registry: StatementRegistry,
        public globalLabel: string | null = null
    ) {
        this.screens = new ScreenParser(registry);
        this.statements = new Map<string, StatementParser>([
            ["$", (lexer, start) => this.parseOneLinePython(lexer, start)],
            ["call", (lexer, start) => this.parseCall(lexer, start)],
            ["camera", (lexer, start) => this.parseLayer(lexer, start, "camera")],
            ["default", (lexer, start) => this.parseDefine(lexer, start, "default")],
            ["define", (lexer, start) => this.parseDefine(lexer, start, "define")],
            ["hide", (lexer, start) => this.parseImageCommand(lexer, start, "hide")],
            ["if", (lexer, start) => this.parseIf(lexer, start, ["elif", "else"])],
            ["IF", (lexer, start) => this.parseIf(lexer, start, ["ELIF", "ELSE"])],
            ["image", (lexer, start) => this.parseImage(lexer, start)],
            ["init", (lexer, start) => this.parseInit(lexer, start)],
            ["jump", (lexer, start) => this.parseJump(lexer, start)],
            ["label", (lexer, start) => this.parseLabel(lexer, start)],
            ["menu", (lexer, start) => this.parseMenu(lexer, start)],
            ["pass", (lexer, start) => this.parsePass(lexer, start)],
            ["python", (lexer, start) => this.parsePython(lexer, start)],
            ["return", (lexer, start) => this.parseReturn(lexer, start)],
            ["rpy", (lexer, start) => this.parseDirective(lexer, start)],
            ["scene", (lexer, start) => this.parseScene(lexer, start)],
            ["screen", (lexer, start) => this.screens.parse(lexer, start)],
            ["show", (lexer, start) => this.parseShow(lexer, start)],
            ["style", (lexer, start) => this.parseStyle(lexer, start)],
            ["testcase", (lexer, start) => this.parseTest(lexer, start, "testcase")],
            ["testsuite", (lexer, start) => this.parseTest(lexer, start, "testsuite")],
            ["transform", (lexer, start) => this.parseTransform(lexer, start)],
            ["translate", (lexer, start) => this.parseTranslate(lexer, start)],
            ["while", (lexer, start) => this.parseWhile(lexer, start)],
            ["with", (lexer, start) => this.parseWith(lexer, start)],
        ]);
    }

    parse(source: string, lines: LogicalLine[], issues: Issue[]): Statement[] {
        return this.parseLines(new Lexer(source, lines, issues));
    }

    private parseLines(lexer: Lexer): Statement[] {
        const block: Statement[] = [];
        while (lexer.advance()) {
            const { line } = lexer;
            block.push(this.parseStatement(lexer));
            // Lines nested under a statement without a block still count.
            if (lexer.hasFailed && lexer.line === line && line.children.length > 0 && !hasBlock(block[block.length - 1])) {
                block.push(...this.parseLines(lexer.child([])));
            }
        }
        return block;
    }

    private parseBlock(lexer: Lexer): Statement[] {
        return this.parseLines(lexer.child());
    }

    private parseStatement(lexer: Lexer): Statement {
        if (lexer.line.isPythonBlock) {
            const { start, end } = lexer.line;
            lexer.pos = end;
            return { kind: "python", start, end, early: false, hide: false, store: null, oneLine: false, code: { start, end } };
        }
        lexer.skipSpace();
        const start = lexer.pos;

        const registered = this.registry.match(lexer);
        if (registered) return this.parseRegistered(lexer, start, registered);

        const word = lexer.match("$") ? "$" : lexer.word()?.text;
        const parse = word && this.statements.get(word);
        if (parse) return parse(lexer, start);

        lexer.pos = start;
        return this.parseSay(lexer, start);
    }

    private parseColon(lexer: Lexer): void {
        lexer.requireText(":");
        lexer.expectEol();
    }

    private finish(lexer: Lexer, name: string): number {
        lexer.expectEol();
        lexer.expectNoBlock(name);
        return lexer.line.end;
    }

    private resolveLabel(lexer: Lexer, name: Name | null): string | null {
        if (!name) return null;
        if (!name.text.startsWith(".")) return name.text;
        if (this.globalLabel) return this.globalLabel + name.text;
        return lexer.fail("A local label needs a global label before it.", "syntax", name);
    }

    private enterLabel(fullName: string | null): void {
        if (fullName) this.globalLabel = fullName.split(".")[0];
    }

    private parseLabel(lexer: Lexer, start: number): Statement {
        const name = lexer.require(lexer.labelName(), "a label name");
        const fullName = this.resolveLabel(lexer, name);
        this.enterLabel(fullName);
        const parameters = lexer.parameters();
        const hide = lexer.keyword("hide");
        this.parseColon(lexer);
        return { kind: "label", start, end: blockEnd(lexer), name, fullName, parameters, hide, block: this.parseBlock(lexer) };
    }

    private parseJump(lexer: Lexer, start: number): Statement {
        const isExpression = lexer.keyword("expression");
        const expression = isExpression ? lexer.require(lexer.simpleExpression(), "an expression") : null;
        const target = isExpression ? null : lexer.require(lexer.labelName(), "a label name");
        const fullName = this.resolveLabel(lexer, target);
        return { kind: "jump", start, end: this.finish(lexer, "jump"), target, fullName, expression };
    }

    private parseCall(lexer: Lexer, start: number): Statement {
        const isExpression = lexer.keyword("expression");
        const expression = isExpression ? lexer.require(lexer.simpleExpression(), "an expression") : null;
        const target = isExpression ? null : lexer.require(lexer.labelName(), "a label name");
        const fullName = this.resolveLabel(lexer, target);
        lexer.keyword("pass");
        const args = lexer.arguments();
        const from = lexer.keyword("from") ? lexer.require(lexer.labelName(), "a label name") : null;
        return { kind: "call", start, end: this.finish(lexer, "call"), target, fullName, expression, arguments: args, from };
    }

    private parseReturn(lexer: Lexer, start: number): Statement {
        const value = lexer.rest();
        return { kind: "return", start, end: this.finish(lexer, "return"), value };
    }

    private parsePass(lexer: Lexer, start: number): Statement {
        return { kind: "pass", start, end: this.finish(lexer, "pass") };
    }

    private parseIf(lexer: Lexer, start: number, [otherwiseIf, otherwise]: [string, string]): Statement {
        const branches: ConditionalBranch[] = [];
        let keyword: string | null = otherwise === "ELSE" ? "IF" : "if";
        let branchStart = start;
        let end = start;

        while (keyword) {
            const condition = keyword === otherwise ? null : lexer.condition();
            this.parseColon(lexer);
            lexer.expectBlock(keyword);
            end = blockEnd(lexer);
            branches.push({ start: branchStart, end, condition, block: this.parseBlock(lexer) });
            keyword = keyword === otherwise ? null : lexer.advanceTo([otherwiseIf, otherwise]);
            branchStart = lexer.line.start;
        }

        return { kind: "if", start, end, compileTime: otherwise === "ELSE", branches };
    }

    private parseWhile(lexer: Lexer, start: number): Statement {
        const condition = lexer.condition();
        this.parseColon(lexer);
        lexer.expectBlock("while");
        return { kind: "while", start, end: blockEnd(lexer), condition, block: this.parseBlock(lexer) };
    }

    private parseMenu(lexer: Lexer, start: number): Statement {
        lexer.expectBlock("menu");
        const name = lexer.labelName();
        const fullName = this.resolveLabel(lexer, name);
        this.enterLabel(fullName);
        const menu: MenuStatement = {
            kind: "menu",
            start,
            end: blockEnd(lexer),
            name,
            fullName,
            arguments: lexer.arguments(),
            set: null,
            with: null,
            say: null,
            items: [],
        };
        this.parseColon(lexer);

        const inner = lexer.child();
        while (inner.advance()) this.parseMenuLine(inner, menu);
        if (!menu.items.some((item) => item.block)) lexer.fail("This menu does not contain any choices.");
        return menu;
    }

    private parseMenuLine(lexer: Lexer, menu: MenuStatement): void {
        const start = lexer.pos;
        for (const clause of ["with", "set"] as const) {
            if (!lexer.keyword(clause)) continue;
            menu[clause] = lexer.require(lexer.simpleExpression(), "an expression");
            this.finish(lexer, clause);
            return;
        }

        const who = lexer.simpleExpression();
        const say = who && this.parseSayText(lexer, start, who);
        if (say) {
            if (menu.say) lexer.fail("A menu may contain only one say statement.");
            if (menu.items.some((item) => !item.block)) lexer.fail("A menu cannot contain both a caption and a say statement.");
            menu.say = { ...say, interact: false };
            this.finish(lexer, "say");
            return;
        }

        lexer.pos = start;
        const label = lexer.string();
        if (!label) {
            lexer.fail("Expected a menu choice.");
            return;
        }
        if (lexer.eol()) {
            lexer.expectNoBlock("caption");
            if (menu.say) lexer.fail("A menu cannot contain both a caption and a say statement.");
            menu.items.push({ start, end: label.end, label, arguments: null, condition: null, block: null });
            return;
        }

        const args = lexer.arguments();
        const condition = lexer.keyword("if") ? lexer.condition() : null;
        this.parseColon(lexer);
        lexer.expectBlock("choice");
        menu.items.push({ start, end: blockEnd(lexer), label, arguments: args, condition, block: this.parseBlock(lexer) });
    }

    private parseImageSpecifier(lexer: Lexer): ImageSpecifier {
        lexer.skipSpace();
        const image: ImageSpecifier = {
            start: lexer.pos,
            end: lexer.pos,
            name: [],
            expression: null,
            tag: null,
            at: [],
            layer: null,
            zorder: null,
            behind: [],
        };

        if (lexer.keyword("expression") || lexer.keyword("image")) {
            image.expression = lexer.require(lexer.simpleExpression({ image: true }), "an expression");
        } else {
            image.name = this.parseImageName(lexer);
            image.expression = lexer.simpleExpression({ image: true });
        }

        while (!lexer.hasFailed) {
            if (lexer.keyword("onlayer")) {
                if (image.layer) lexer.fail("The onlayer clause appears more than once.");
                image.layer = lexer.require(lexer.imageNameComponent(), "a layer name");
            } else if (lexer.keyword("at")) {
                if (image.at.length > 0) lexer.fail("The at clause appears more than once.");
                image.at = lexer.expressionList(true);
            } else if (lexer.keyword("as")) {
                if (image.tag) lexer.fail("The as clause appears more than once.");
                image.tag = lexer.require(lexer.name(), "a tag name");
            } else if (lexer.keyword("zorder")) {
                if (image.zorder) lexer.fail("The zorder clause appears more than once.");
                image.zorder = lexer.require(lexer.simpleExpression({ image: true }), "an expression");
            } else if (lexer.keyword("behind")) {
                if (image.behind.length > 0) lexer.fail("The behind clause appears more than once.");
                do {
                    const tag = lexer.require(lexer.name(), "a tag name");
                    if (!tag) break;
                    image.behind.push(tag);
                } while (lexer.match(","));
            } else {
                break;
            }
        }

        image.end = lexer.pos;
        return image;
    }

    private parseImageName(lexer: Lexer): Name[] {
        const name: Name[] = [];
        for (let part = lexer.require(lexer.imageNameComponent(), "an image name"); part; part = lexer.imageNameComponent()) name.push(part);
        return name;
    }

    private parseImageCommand(lexer: Lexer, start: number, kind: ImageCommand["kind"]): ImageCommand {
        const image = this.parseImageSpecifier(lexer);
        const transition = lexer.keyword("with") ? lexer.require(lexer.simpleExpression(), "a transition") : null;
        const command: ImageCommand = { kind, start, end: lexer.pos, image, layer: image.layer, with: transition, atl: null };
        if (kind !== "hide" && lexer.match(":")) {
            lexer.expectBlock(kind, "empty-atl");
            command.atl = parseAtl(lexer, this.registry);
            command.end = blockEnd(lexer);
        } else {
            lexer.expectNoBlock(kind);
        }
        lexer.expectEol();
        return command;
    }

    private parseScene(lexer: Lexer, start: number): Statement {
        let layer: Name | null = null;
        if (lexer.keyword("onlayer")) {
            layer = lexer.require(lexer.imageNameComponent(), "a layer name");
            const transition = lexer.keyword("with") ? lexer.require(lexer.simpleExpression(), "a transition") : null;
            lexer.expectNoBlock("scene");
            lexer.expectEol();
            return { kind: "scene", start, end: lexer.pos, image: null, layer, with: transition, atl: null };
        }
        if (lexer.eol()) {
            lexer.expectNoBlock("scene");
            return { kind: "scene", start, end: lexer.pos, image: null, layer, with: null, atl: null };
        }
        return this.parseImageCommand(lexer, start, "scene");
    }

    private parseShow(lexer: Lexer, start: number): Statement {
        return lexer.keyword("layer") ? this.parseLayer(lexer, start, "show layer") : this.parseImageCommand(lexer, start, "show");
    }

    private parseLayer(lexer: Lexer, start: number, kind: "show layer" | "camera"): Statement {
        const name = lexer.imageNameComponent();
        const layer = kind === "camera" ? name : lexer.require(name, "a layer name");
        const at = lexer.keyword("at") ? lexer.expressionList() : [];
        const hasAtl = lexer.match(":");
        if (hasAtl) lexer.expectBlock(kind, "empty-atl");
        else lexer.expectNoBlock(kind);
        lexer.expectEol();
        return { kind, start, end: blockEnd(lexer), layer, at, atl: hasAtl ? parseAtl(lexer, this.registry) : null };
    }

    private parseWith(lexer: Lexer, start: number): Statement {
        const value = lexer.require(lexer.simpleExpression(), "a transition");
        return { kind: "with", start, end: this.finish(lexer, "with"), value };
    }

    private parseImage(lexer: Lexer, start: number): Statement {
        const name = this.parseImageName(lexer);
        const dashed = name.find((part) => part.text.startsWith("-"));
        if (dashed) lexer.fail("Image name components may not begin with a '-'.", "syntax", dashed);

        if (lexer.match(":")) {
            lexer.expectEol();
            lexer.expectBlock("image", "empty-atl");
            return { kind: "image", start, end: blockEnd(lexer), name, value: null, atl: parseAtl(lexer, this.registry) };
        }
        lexer.requireText("=");
        const value = lexer.require(lexer.rest(), "an expression");
        return { kind: "image", start, end: this.finish(lexer, "image"), name, value, atl: null };
    }

    // `store.name`, where every part after the first may be a keyword.
    private parseVariablePath(lexer: Lexer, first: Name | null): Name[] {
        const path = first ? [first] : [];
        while (first && lexer.match(".")) {
            const part = lexer.require(lexer.word(), "a name");
            if (!part) break;
            path.push(part);
        }
        return path;
    }

    private parseDefine(lexer: Lexer, start: number, kind: "define" | "default"): Statement {
        const priority = lexer.integer();
        const path = this.parseVariablePath(lexer, lexer.require(lexer.word(), "a variable name"));
        let index: Expression | null = null;
        let operator = "=";

        if (kind === "define") {
            if (lexer.match("[")) {
                index = lexer.delimitedPython("]");
                lexer.requireText("]");
            }
            if (lexer.match("+=")) operator = "+=";
            else if (lexer.match("|=")) operator = "|=";
            else lexer.requireText("=");
        } else {
            lexer.requireText("=");
        }

        const value = lexer.require(lexer.rest(), "an expression");
        return { kind, start, end: this.finish(lexer, kind), priority, path, index, operator, value };
    }

    private parseTransform(lexer: Lexer, start: number): Statement {
        const priority = lexer.integer();
        const path = this.parseVariablePath(lexer, lexer.require(lexer.name(), "a transform name"));
        const parameters = lexer.parameters();
        const starred = parameters?.items.find((parameter) => parameter.star);
        if (starred) lexer.fail(`A transform does not take '${starred.star}${starred.name.text}'.`, "syntax", starred.name);
        this.parseColon(lexer);
        lexer.expectBlock("transform", "empty-atl");
        return { kind: "transform", start, end: blockEnd(lexer), priority, path, parameters, atl: parseAtl(lexer, this.registry) };
    }

    private parseOneLinePython(lexer: Lexer, start: number): Statement {
        const code = lexer.require(lexer.rest(), "Python code");
        return { kind: "python", start, end: this.finish(lexer, "one-line python"), oneLine: true, early: false, hide: false, store: null, code };
    }

    private parsePython(lexer: Lexer, start: number): Statement {
        let early = false;
        let hide = false;
        let store: Name | null = null;
        while (!lexer.hasFailed) {
            if (lexer.keyword("early")) {
                if (early) lexer.fail("The 'early' modifier appears more than once.");
                early = true;
            } else if (lexer.keyword("hide")) {
                if (hide) lexer.fail("The 'hide' modifier appears more than once.");
                hide = true;
            } else if (lexer.keyword("in")) {
                if (store) lexer.fail("The 'in' clause appears more than once.");
                store = lexer.require(lexer.dottedName(), "a store name");
            } else {
                break;
            }
        }
        this.parseColon(lexer);
        lexer.expectBlock("python");
        return { kind: "python", start, end: blockEnd(lexer), oneLine: false, early, hide, store, code: blockSpan(lexer) };
    }

    private parseInit(lexer: Lexer, start: number): Statement {
        if (lexer.keyword("offset")) {
            lexer.requireText("=");
            const value = lexer.require(lexer.integer(), "a number");
            return { kind: "directive", start, end: this.finish(lexer, "init offset"), name: "init offset", value };
        }

        const priority = lexer.integer();
        if (lexer.match(":")) {
            lexer.expectEol();
            lexer.expectBlock("init");
            return { kind: "init", start, end: blockEnd(lexer), priority, block: this.parseBlock(lexer) };
        }
        if (lexer.eol()) {
            lexer.fail("The init statement expects a block or a statement.");
            return { kind: "init", start, end: blockEnd(lexer), priority, block: this.parseBlock(lexer) };
        }
        const statement = this.parseStatement(lexer);
        return { kind: "init", start, end: statement.end, priority, block: [statement] };
    }

    private parseStyle(lexer: Lexer, start: number): StyleStatement {
        const style: StyleStatement = {
            kind: "style",
            start,
            end: blockEnd(lexer),
            name: lexer.require(lexer.word(), "a style name"),
            parent: null,
            clear: false,
            take: null,
            variant: null,
            deleted: [],
            properties: [],
        };
        const seen = new Set<string>();

        while (this.parseStyleClause(lexer, style, seen));
        if (!lexer.match(":")) {
            this.finish(lexer, "style");
            return style;
        }

        lexer.expectBlock("style");
        lexer.expectEol();
        const inner = lexer.child();
        while (inner.advance()) {
            while (this.parseStyleClause(inner, style, seen));
            inner.expectEol();
        }
        return style;
    }

    private parseStyleClause(lexer: Lexer, style: StyleStatement, seen: Set<string>): boolean {
        if (lexer.hasFailed) return false;

        if (lexer.keyword("is")) {
            if (style.parent) lexer.fail("The parent clause appears more than once.");
            style.parent = lexer.require(lexer.word(), "a style name");
            return true;
        }
        if (lexer.keyword("clear")) {
            style.clear = true;
            return true;
        }
        if (lexer.keyword("take")) {
            if (style.take) lexer.fail("The take clause appears more than once.");
            style.take = lexer.require(lexer.name(), "a style name");
            return true;
        }
        if (lexer.keyword("variant")) {
            if (style.variant) lexer.fail("The variant clause appears more than once.");
            style.variant = lexer.require(lexer.simpleExpression(), "an expression");
            return true;
        }

        const isDeletion = lexer.keyword("del");
        const name = isDeletion ? lexer.require(lexer.name(), "a style property") : lexer.name();
        if (!name) return false;
        if (!styleProperties.has(name.text) && (isDeletion || name.text !== "properties")) {
            lexer.fail(`The style property '${name.text}' is not known.`, "unknown-property", name);
        }
        if (isDeletion) {
            style.deleted.push(name);
            return true;
        }
        if (seen.has(name.text)) lexer.fail(`The style property '${name.text}' appears more than once.`, "syntax", name);
        seen.add(name.text);
        const value = lexer.require(lexer.simpleExpression(), `a value for '${name.text}'`);
        style.properties.push({ name, value });
        return true;
    }

    private parseTranslate(lexer: Lexer, start: number): Statement {
        const language = lexer.require(lexer.name(), "a language");
        const identifier = lexer.require(lexer.hash(), "a translation identifier");

        if (identifier?.text === "strings") return this.parseTranslateStrings(lexer, start, language);
        if (identifier?.text === "python" || identifier?.text === "style") {
            const parse = identifier.text === "python" ? this.parsePython : this.parseStyle;
            const statement = parse.call(this, lexer, identifier.start);
            return { kind: "translate", start, end: statement.end, language, identifier: null, block: [statement] };
        }

        this.parseColon(lexer);
        lexer.expectBlock("translate");
        return { kind: "translate", start, end: blockEnd(lexer), language, identifier, block: this.parseBlock(lexer) };
    }

    private parseTranslateStrings(lexer: Lexer, start: number, language: Name | null): Statement {
        this.parseColon(lexer);
        lexer.expectBlock("translate strings");
        const strings: TranslatedString[] = [];
        let pending: TranslatedString | null = null;
        const inner = lexer.child();

        while (inner.advance()) {
            if (inner.keyword("old")) {
                if (pending) inner.fail("The previous string is missing a translation.");
                const old = inner.require(inner.pythonStrings(), "a string");
                pending = old && { old, new: null };
                if (pending) strings.push(pending);
            } else if (inner.keyword("new")) {
                const value = inner.require(inner.pythonStrings(), "a string");
                if (pending) pending.new = value;
                else inner.fail("There is no string to translate.");
                pending = null;
            } else {
                inner.fail("Expected 'old' or 'new'.");
            }
        }
        if (pending) inner.fail("The final string is missing a translation.");
        return { kind: "translate strings", start, end: blockEnd(lexer), language, strings };
    }

    private parseTest(lexer: Lexer, start: number, kind: "testcase" | "testsuite"): Statement {
        const name = lexer.require(lexer.dottedName(), "a test name");
        this.parseColon(lexer);
        lexer.expectBlock(kind);
        return { kind, start, end: blockEnd(lexer), name, rawBlock: blockSpan(lexer) };
    }

    private parseDirective(lexer: Lexer, start: number): Statement {
        const name = lexer.word();
        if (name?.text !== "monologue" && name?.text !== "python") lexer.fail("Expected 'monologue' or 'python' after 'rpy'.");
        const value = lexer.require(lexer.rest(), "a value");
        return { kind: "directive", start, end: this.finish(lexer, "rpy"), name: `rpy ${name?.text ?? ""}`.trim(), value };
    }

    private parseRegistered(lexer: Lexer, start: number, { name, block }: RegisteredStatement): Statement {
        lexer.skipSpace();
        const restStart = lexer.pos;
        const statement: UserStatement = {
            kind: "user",
            start,
            end: blockEnd(lexer),
            name,
            rest: { start: restStart, end: lexer.line.end },
            screen: null,
            block: [],
            atl: null,
            rawBlock: null,
        };

        if (block === false) lexer.expectNoBlock(name);
        else if (block === true || block === "script" || block === "atl" || block === "lex") lexer.expectBlock(name);

        if (block === "script" || block === "script-possible") statement.block = this.parseBlock(lexer);
        else if ((block === "atl" || block === "atl-possible") && lexer.line.children.length > 0) statement.atl = parseAtl(lexer, this.registry);
        else statement.rawBlock = blockSpan(lexer);

        if (name === "show screen" || name === "call screen" || name === "hide screen") {
            statement.screen = this.parseScreenReference(lexer);
            lexer.expectEol();
        }
        lexer.pos = lexer.line.end;
        return statement;
    }

    private parseScreenReference(lexer: Lexer): ScreenReference {
        const isExpression = lexer.keyword("expression");
        const expression = isExpression ? lexer.require(lexer.simpleExpression(), "an expression") : null;
        const name = isExpression ? null : lexer.require(lexer.name(), "a screen name");
        lexer.keyword("pass");
        const reference: ScreenReference = { name, expression, arguments: lexer.arguments(), tag: null, layer: null, zorder: null, with: null };

        while (!lexer.hasFailed) {
            if (lexer.keyword("nopredict")) continue;
            else if (lexer.keyword("with")) reference.with = lexer.require(lexer.simpleExpression(), "a transition");
            else if (lexer.keyword("onlayer")) reference.layer = lexer.require(lexer.name(), "a layer name");
            else if (lexer.keyword("zorder")) reference.zorder = lexer.require(lexer.simpleExpression(), "an expression");
            else if (lexer.keyword("as")) reference.tag = lexer.require(lexer.name(), "a tag name");
            else break;
        }
        return reference;
    }

    private parseSay(lexer: Lexer, start: number): Statement {
        const beforeIssues = lexer.issues.length;
        const what = lexer.string();
        const narration = what && this.parseSayClauses(lexer, start, null, [], [], what);
        if (narration && lexer.eol()) {
            lexer.expectNoBlock("say");
            return narration;
        }

        lexer.pos = start;
        lexer.issues.length = beforeIssues;
        lexer.resetFailed();
        const who = lexer.simpleExpression({ operator: false });
        const say = who && this.parseSayText(lexer, start, who);
        if (say) {
            this.finish(lexer, "say");
            return say;
        }

        lexer.pos = start;
        lexer.issues.length = beforeIssues;
        lexer.resetFailed();
        lexer.fail("Expected a statement.", "unknown-statement");
        // The contents of an unknown statement follow unknown rules.
        const block = this.parseLines(lexer.child([]));
        return { kind: "error", start, end: blockEnd(lexer), block };
    }

    // Parses image attributes and dialogue text following a speaker.
    private parseSayText(lexer: Lexer, start: number, who: Expression): SayStatement | null {
        const attributes = this.parseSayAttributes(lexer);
        const temporary = lexer.match("@") ? this.parseSayAttributes(lexer) : [];
        const what = lexer.string();
        return what && this.parseSayClauses(lexer, start, who, attributes, temporary, what);
    }

    private parseSayAttributes(lexer: Lexer): Name[] {
        const attributes: Name[] = [];
        for (let part = lexer.imageNameComponent(); part; part = lexer.imageNameComponent()) attributes.push(part);
        return attributes;
    }

    private parseSayClauses(
        lexer: Lexer,
        start: number,
        who: Expression | null,
        attributes: Name[],
        temporaryAttributes: Name[],
        what: StringLiteral
    ): SayStatement {
        let args: Arguments | null = null;
        let transition: Expression | null = null;
        let identifier: Name | null = null;
        let interact = true;

        while (!lexer.hasFailed) {
            if (lexer.keyword("nointeract")) {
                interact = false;
            } else if (lexer.keyword("with")) {
                if (transition) lexer.fail("The with clause appears more than once.");
                transition = lexer.require(lexer.simpleExpression(), "a transition");
            } else if (lexer.keyword("id")) {
                identifier = lexer.require(lexer.name(), "a translation identifier");
            } else {
                const next = lexer.arguments();
                if (!next) break;
                if (args) lexer.fail("A say statement can take only one set of arguments.");
                args = next;
            }
        }

        return {
            kind: "say",
            start,
            end: lexer.pos,
            who,
            attributes,
            temporaryAttributes,
            what,
            arguments: args,
            with: transition,
            identifier,
            interact,
        };
    }
}

// True if the parser already consumed indented child lines.
function hasBlock(statement: Statement): boolean {
    switch (statement.kind) {
        case "call":
        case "default":
        case "define":
        case "directive":
        case "hide":
        case "jump":
        case "pass":
        case "return":
        case "say":
        case "with":
            return false;
        case "python":
            return !statement.oneLine;
        case "image":
        case "scene":
        case "show":
        case "show layer":
        case "camera":
            return statement.atl !== null;
        case "user":
            return statement.block.length > 0 || statement.atl !== null || statement.rawBlock !== null;
        default:
            return true;
    }
}
