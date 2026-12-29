import { AtlBlock, AtlBlockStatement, AtlInherit, AtlMotion, AtlSimpleStatement, AtlStatement, Expression, Name } from "./ast";
import { atlWarpers, isAtlProperty } from "./grammar";
import { Lexer } from "./lexer";
import { StatementRegistry } from "./statement-registry";

/** Parses the block under the lexer's current line as ATL. */
export function parseAtl(parent: Lexer, registry: StatementRegistry, nested = false): AtlBlock {
    const lexer = parent.child();
    const lines = parent.line.children;
    const block: AtlBlock = {
        start: lines[0]?.start ?? parent.line.end,
        end: blockEnd(parent),
        animation: false,
        statements: [],
    };

    while (lexer.advance()) {
        do {
            parseStatement(lexer, registry, block, nested);
        } while (!lexer.hasFailed && !lexer.eol() && lexer.requireText(",") && !lexer.eol());
    }

    return block;
}

/** End of the last line nested under the lexer's current line. */
export function blockEnd(lexer: Lexer): number {
    let { line } = lexer;
    while (line.children.length > 0) line = line.children[line.children.length - 1];
    return line.end;
}

function parseStatement(lexer: Lexer, registry: StatementRegistry, block: AtlBlock, nested: boolean): void {
    lexer.skipSpace();
    const start = lexer.pos;
    const first = lexer.word();

    const simple = (kind: AtlSimpleStatement["kind"], value: Expression | null) => {
        if (kind !== "repeat") lexer.expectNoBlock(kind);
        block.statements.push({ kind, start, end: lexer.pos, value });
    };

    const withBlock = (kind: AtlBlockStatement["kind"], expression: Expression | null) => {
        const body = parseBody(lexer, registry, kind);
        block.statements.push({ kind, start, end: blockEnd(lexer), expression, block: body });
    };

    switch (first?.text) {
        case "repeat":
            return simple("repeat", lexer.simpleExpression());
        case "block":
        case "parallel":
            return withBlock(first.text, null);
        case "contains": {
            const expression = lexer.simpleExpression();
            if (!expression) return withBlock("contains", null);
            lexer.expectNoBlock("contains");
            block.statements.push({ kind: "contains", start, end: lexer.pos, expression, block: null });
            return undefined;
        }
        case "choice":
            return withBlock("choice", lexer.simpleExpression());
        case "on": {
            const event = lexer.require(lexer.word(), "an event name");
            const events = event ? [event] : [];
            while (lexer.match(",")) {
                const next = lexer.word();
                if (!next) break;
                events.push(next);
            }
            const body = parseBody(lexer, registry, "on");
            block.statements.push({ kind: "on", start, end: blockEnd(lexer), events, block: body });
            return undefined;
        }
        case "time":
        case "function":
            return simple(first.text, lexer.require(lexer.simpleExpression(), "an expression"));
        case "event":
            return simple("event", lexer.require(lexer.word(), "an event name"));
        case "pass":
            return simple("pass", null);
        case "animation":
            lexer.expectNoBlock("animation");
            block.animation = true;
            return undefined;
        case "inherit":
            block.statements.push(parseInherit(lexer, start, nested));
            return undefined;
        default:
            lexer.pos = start;
            block.statements.push(parseMotion(lexer, registry));
            return undefined;
    }
}

function parseBody(lexer: Lexer, registry: StatementRegistry, kind: string): AtlBlock {
    lexer.requireText(":");
    lexer.expectEol();
    lexer.expectBlock(kind);
    return parseAtl(lexer, registry, true);
}

function parseInherit(lexer: Lexer, start: number, nested: boolean): AtlInherit {
    if (nested) lexer.fail("The inherit statement may only be used in the outermost block of a transform.");
    const properties: Name[] = [];
    if (!lexer.keyword("None")) {
        do {
            const name = lexer.require(lexer.name(), "a property name or None");
            if (!name) break;
            properties.push(name);
        } while (lexer.match(","));
    }
    lexer.expectNoBlock("inherit");
    return { kind: "inherit", start, end: lexer.pos, properties };
}

function parseMotion(outer: Lexer, registry: StatementRegistry): AtlStatement {
    const start = outer.pos;
    const motion: AtlMotion = {
        kind: "motion",
        start,
        end: start,
        warper: null,
        warpFunction: null,
        duration: null,
        properties: [],
        expressions: [],
        revolution: null,
        circles: null,
    };

    const first = outer.name();
    const required = () => outer.require(outer.simpleExpression(), "an expression");
    if (first && (atlWarpers.has(first.text) || registry.isWarper(first.text))) {
        motion.warper = first;
        motion.duration = required();
    } else if (first?.text === "warp") {
        motion.warpFunction = required();
        motion.duration = required();
    } else {
        outer.pos = start;
    }

    let lexer = outer;
    let afterExpression = false;

    while (!lexer.hasFailed) {
        if (lexer === outer && (motion.warper || motion.warpFunction) && lexer.match(":")) {
            lexer.expectEol();
            lexer.expectBlock("ATL", "empty-atl");
            lexer = outer.child();
            if (!lexer.advance()) break;
            lexer.expectNoBlock("ATL");
        }

        if (lexer !== outer && lexer.eol()) {
            if (!lexer.advance()) break;
            lexer.expectNoBlock("ATL");
        }

        const followsExpression = afterExpression;
        afterExpression = false;
        if (lexer.keyword("pass")) continue;

        const before = lexer.pos;
        const word = lexer.name();

        if (word?.text === "clockwise" || word?.text === "counterclockwise") {
            motion.revolution = word;
            continue;
        }
        if (word?.text === "circles") {
            motion.circles = lexer.require(lexer.simpleExpression(), "an expression");
            continue;
        }
        if (word && isAtlProperty(word.text)) {
            const value = lexer.require(lexer.simpleExpression(), `a value for '${word.text}'`);
            if (!value) break;
            const knots: Expression[] = [];
            while (lexer.keyword("knot") || (lexer !== outer && lexer.eol() && lexer.advanceTo(["knot"]) !== null)) {
                if (lexer !== outer) lexer.expectNoBlock("ATL");
                const knot = lexer.require(lexer.simpleExpression(), "an expression");
                if (!knot) break;
                knots.push(knot);
            }
            motion.properties.push({ name: word, value, knots });
            continue;
        }

        lexer.pos = before;
        const value = lexer.simpleExpression();
        if (!value) {
            if (lexer === outer) break;
            lexer.fail("Expected an ATL property or expression.");
            lexer.pos = lexer.line.end;
            continue;
        }
        if (followsExpression) {
            lexer.fail("Two expressions follow each other. Check for a misspelled property, or separate them with pass.", "unknown-property", value);
        }
        afterExpression = true;
        const transition = lexer.keyword("with") ? lexer.require(lexer.simpleExpression(), "a transition") : null;
        motion.expressions.push({ value, with: transition });
    }

    if (lexer === outer) outer.expectNoBlock("ATL");
    motion.end = Math.max(outer.pos, lexer.pos);
    return motion;
}
