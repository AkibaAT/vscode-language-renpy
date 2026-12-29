import { findMatchingBracket, splitCallArguments, stringContents, Token, tokenize, TokenKind } from "./python/tokenizer";
import { BlockType, DisplayableGrammar, engineDisplayable, engineStatements, translatableStatements } from "./grammar";
import { Lexer } from "./lexer";
import { readStatementSyntax, StatementSyntax } from "./statement-syntax";

export interface RegisteredStatement {
    name: string;
    /** Null when the registration does not state it literally. */
    block: BlockType | null;
    isFromGame: boolean;
    /** True when translations may replace it. */
    isTranslatable: boolean;
    /** Null when nothing describes its arguments. */
    syntax: StatementSyntax | null;
}

interface TrieNode {
    words: Map<string, TrieNode>;
    statement: RegisteredStatement | null;
}

interface FileRegistrations {
    statements: RegisteredStatement[];
    displayables: Map<string, DisplayableGrammar>;
    warpers: string[];
}

const REGISTER_NAMES = new Set(["register_statement", "register_sl_statement", "register_sl_displayable"]);
const BLOCK_TYPES = new Set<string>(["possible", "script", "script-possible", "atl", "atl-possible", "lex"]);

/** Registry of built-in and project-registered custom statements. */
export class StatementRegistry {
    private readonly files = new Map<string, FileRegistrations>();
    private root = newNode();
    private readonly byName = new Map<string, RegisteredStatement>();
    private displayables = new Map<string, DisplayableGrammar>();
    private warpers = new Set<string>();
    private revision = 0;

    constructor() {
        this.rebuild();
    }

    /** Changes whenever scripts may parse differently. */
    get version(): number {
        return this.revision;
    }

    /** Records what a script registers. Returns true if anything changed. */
    update(file: string, source: string): boolean {
        const next = source.includes("register_") || source.includes("atl_warper") ? readRegistrations(source) : null;
        const previous = this.files.get(file);
        if (describe(previous) === describe(next)) return false;
        if (next) this.files.set(file, next);
        else this.files.delete(file);
        this.rebuild();
        return true;
    }

    remove(file: string): boolean {
        return this.update(file, "");
    }

    /** All registered statements, including game-defined ones. */
    get statements(): Iterable<RegisteredStatement> {
        return this.byName.values();
    }

    statement(name: string): RegisteredStatement | undefined {
        return this.byName.get(name);
    }

    /** Custom displayables registered by the game. */
    get gameDisplayables(): Iterable<string> {
        return this.displayables.keys();
    }

    get gameWarpers(): Iterable<string> {
        return this.warpers;
    }

    displayable(name: string): DisplayableGrammar | undefined {
        return this.displayables.get(name) ?? engineDisplayable(name);
    }

    isWarper(name: string): boolean {
        return this.warpers.has(name);
    }

    /** Matches the longest registered statement name at the lexer position. */
    match(lexer: Lexer): RegisteredStatement | null {
        const start = lexer.pos;
        let node = this.root;
        let found: RegisteredStatement | null = null;
        let foundEnd = start;
        for (;;) {
            const word = lexer.word();
            const next = word && node.words.get(word.text);
            if (!next) break;
            node = next;
            if (node.statement) {
                found = node.statement;
                foundEnd = lexer.pos;
            }
        }
        lexer.pos = foundEnd;
        return found;
    }

    private rebuild(): void {
        this.revision++;
        this.root = newNode();
        this.byName.clear();
        this.displayables = new Map();
        this.warpers = new Set();
        for (const [name, block] of Object.entries(engineStatements)) {
            this.add({ name, block, isFromGame: false, isTranslatable: translatableStatements.has(name), syntax: null });
        }
        for (const file of this.files.values()) {
            file.statements.forEach((statement) => this.add(statement));
            file.displayables.forEach((grammar, name) => this.displayables.set(name, grammar));
            file.warpers.forEach((name) => this.warpers.add(name));
        }
    }

    private add(statement: RegisteredStatement): void {
        let node = this.root;
        for (const word of statement.name.split(/\s+/)) {
            let next = node.words.get(word);
            if (!next) {
                next = newNode();
                node.words.set(word, next);
            }
            node = next;
        }
        node.statement = statement;
        this.byName.set(statement.name, statement);
    }
}

function newNode(): TrieNode {
    return { words: new Map(), statement: null };
}

function describe(file: FileRegistrations | null | undefined): string {
    if (!file) return "";
    const displayables = [...file.displayables].map(([name, grammar]) => [name, grammar.positional, grammar.takesChildren, grammar.takesOneChild]);
    return JSON.stringify([file.statements, displayables, file.warpers]);
}

function readRegistrations(source: string): FileRegistrations | null {
    const file: FileRegistrations = { statements: [], displayables: new Map(), warpers: [] };
    const tokens = tokenize(source, { start: 0, end: source.length }, false, true);

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind === TokenKind.Operator && token.text === "@") {
            const warper = readWarperDecorator(tokens, i);
            if (warper) file.warpers.push(warper);
            continue;
        }
        if (token.kind !== TokenKind.Name || !REGISTER_NAMES.has(token.text)) continue;
        const openIdx = i + 1;
        if (tokens[openIdx]?.kind !== TokenKind.Operator || tokens[openIdx].text !== "(") continue;
        const closeIdx = findMatchingBracket(tokens, openIdx);
        const endIdx = closeIdx >= 0 ? closeIdx : tokens.length - 1;

        const name = extractNameArgument(source, tokens, openIdx + 1, endIdx);
        if (!name) continue;

        if (token.text === "register_statement") {
            const isTranslatable = findKeywordArg(tokens, openIdx + 1, endIdx, "translatable")?.text === "True";
            const parseToken = findKeywordArg(tokens, openIdx + 1, endIdx, "parse");
            const parseName = parseToken?.kind === TokenKind.Name ? parseToken.text : null;
            file.statements.push({
                name,
                block: readBlockType(source, tokens, openIdx + 1, endIdx),
                isFromGame: true,
                isTranslatable,
                syntax: readStatementSyntax(parseName, source, tokens),
            });
        } else {
            file.displayables.set(name, readDisplayable(source, tokens, openIdx, endIdx, closeIdx, token.text === "register_sl_statement"));
        }
    }

    return file.statements.length || file.displayables.size || file.warpers.length ? file : null;
}

function readWarperDecorator(tokens: readonly Token[], atIndex: number): string | null {
    let i = atIndex + 1;
    if (tokens[i]?.text === "renpy" && tokens[i + 1]?.text === ".") i += 2;
    if (tokens[i]?.kind !== TokenKind.Name || tokens[i].text !== "atl_warper") return null;
    i++;
    while (i < tokens.length && tokens[i].kind === TokenKind.Newline) i++;
    if (tokens[i]?.text === "def" && tokens[i + 1]?.kind === TokenKind.Name) return tokens[i + 1].text;
    return null;
}

// Extracts either the first positional string argument or `name="..."` at any top-level position.
function extractNameArgument(source: string, tokens: readonly Token[], from: number, to: number): string | null {
    let depth = 0;
    let firstArg: string | null = null;
    let argIndex = 0;
    for (let i = from; i < to; i++) {
        const t = tokens[i];
        if (t.kind === TokenKind.Operator) {
            if ("([{".includes(t.text)) depth++;
            else if (")]}".includes(t.text)) depth = Math.max(0, depth - 1);
            else if (t.text === "," && depth === 0) argIndex++;
            continue;
        }
        if (depth !== 0) continue;
        if (
            t.kind === TokenKind.Name &&
            t.text === "name" &&
            tokens[i + 1]?.kind === TokenKind.Operator &&
            tokens[i + 1].text === "=" &&
            tokens[i + 2]?.kind === TokenKind.String
        ) {
            const value = readSimpleString(source, tokens[i + 2]);
            if (value !== null) return value;
        }
        if (argIndex === 0 && firstArg === null && t.kind === TokenKind.String) {
            firstArg = readSimpleString(source, t);
        }
    }
    return firstArg;
}

function readSimpleString(source: string, token: Token): string | null {
    const contents = stringContents(source, token);
    const text = source.slice(contents.start, contents.end);
    return text.includes("\n") ? null : text.trim() || null;
}

function findKeywordArg(tokens: readonly Token[], from: number, to: number, key: string): Token | null {
    let depth = 0;
    for (let i = from; i < to; i++) {
        const t = tokens[i];
        if (t.kind === TokenKind.Operator) {
            if ("([{".includes(t.text)) depth++;
            else if (")]}".includes(t.text)) depth = Math.max(0, depth - 1);
            continue;
        }
        if (
            depth === 0 &&
            t.kind === TokenKind.Name &&
            t.text === key &&
            tokens[i + 1]?.kind === TokenKind.Operator &&
            tokens[i + 1].text === "=" &&
            i + 2 < to
        ) {
            return tokens[i + 2];
        }
    }
    return null;
}

function readBlockType(source: string, tokens: readonly Token[], from: number, to: number): BlockType | null {
    const value = findKeywordArg(tokens, from, to, "block");
    if (!value) return false;
    if (value.text === "True" || value.text === "False") return value.text === "True";
    if (value.kind === TokenKind.String) {
        const text = readSimpleString(source, value);
        return text && BLOCK_TYPES.has(text) ? (text as BlockType) : null;
    }
    return null;
}

function unquoteLiteral(part: string): string {
    const match = /^(?:[uUrR])?(["'])(.*)\1$/.exec(part.trim());
    return match ? match[2].trim() : part.trim();
}

function readDisplayable(
    source: string,
    tokens: readonly Token[],
    openIdx: number,
    endIdx: number,
    closeIdx: number,
    isStatement: boolean
): DisplayableGrammar {
    const { args } = splitCallArguments(source, tokens[openIdx].start, tokens[endIdx].end);
    const positionalArgs = args.filter((part) => !/^\w+\s*=(?!=)/.test(part));
    const namedToken = findKeywordArg(tokens, openIdx + 1, endIdx, "children") ?? findKeywordArg(tokens, openIdx + 1, endIdx, "nchildren");
    const named = namedToken ? (namedToken.kind === TokenKind.String ? readSimpleString(source, namedToken) : namedToken.text) : null;
    const position = isStatement ? 1 : 3;
    const positionalValue = positionalArgs[position] !== undefined ? unquoteLiteral(positionalArgs[position]) : null;
    const children = named ?? positionalValue ?? (isStatement ? "many" : "0");

    let positional: number | null = 0;
    let i = closeIdx >= 0 ? closeIdx + 1 : tokens.length;
    while (i + 2 < tokens.length) {
        if (tokens[i].kind !== TokenKind.Operator || tokens[i].text !== ".") break;
        const method = tokens[i + 1];
        const nextOpen = i + 2;
        if (method.kind !== TokenKind.Name || tokens[nextOpen].kind !== TokenKind.Operator || tokens[nextOpen].text !== "(") break;
        const nextClose = findMatchingBracket(tokens, nextOpen);
        if (nextClose < 0) break;
        if (method.text === "copy_properties") {
            const target =
                nextOpen + 1 < nextClose && tokens[nextOpen + 1].kind === TokenKind.String ? readSimpleString(source, tokens[nextOpen + 1]) : null;
            const copied = target ? engineDisplayable(target) : undefined;
            if (copied && copied.positional !== null) {
                positional = positional === null ? copied.positional : positional + copied.positional;
            } else {
                positional = null;
            }
        } else if (method.text === "add_positional" && positional !== null) {
            positional++;
        }
        i = nextClose + 1;
    }
    return displayableGrammar(positional, children);
}

function displayableGrammar(positional: number | null, children: string): DisplayableGrammar {
    return { positional, takesChildren: children !== "0", takesOneChild: children === "1", keywords: null };
}
