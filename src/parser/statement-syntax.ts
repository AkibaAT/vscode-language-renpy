import { findMatchingBracket, Token, tokenize, TokenKind } from "./python/tokenizer";

/** An argument described by a parse function's docstring. */
export interface StatementArgument {
    name: string;
    type: string;
    documentation: string;
}

/** Syntax specification extracted from a custom statement's parse function. */
export interface StatementSyntax {
    summary: string;
    positional: StatementArgument[];
    keywords: StatementArgument[];
}

const DOCSTRING = /^\s*[rRuU]?("""|''')([^]*?)\1|^\s*[rRuU]?(["'])(.*?)\3/;
const KEYWORD_CALL = /\.keyword\(\s*[rRuU]?(["'])(\w+)\1/g;
const SECTION = /^(?:(Keyword )?Arg(?:ument)?s)\s*:$/;
const ARGUMENT = /^(\w+)\s*(?:\(([^)]*)\))?\s*:\s*(.*)$/;

export function readStatementSyntax(parse: string | null, source: string, tokens?: readonly Token[]): StatementSyntax | null {
    const info = parse ? functionInfo(source, parse, tokens) : null;
    if (!info) return null;

    const docstring = DOCSTRING.exec(info.body);
    const syntax = readDocstring(docstring?.[2] ?? docstring?.[4] ?? "");
    // Ignore Args entries that document the Python parse function's own parameters (e.g. `lexer`).
    syntax.positional = syntax.positional.filter((arg) => !info.params.has(arg.name));

    const existingKeywords = new Set(syntax.keywords.map((arg) => arg.name));
    for (const match of info.body.matchAll(KEYWORD_CALL)) {
        const keyword = match[2];
        if (!existingKeywords.has(keyword)) {
            existingKeywords.add(keyword);
            syntax.keywords.push({ name: keyword, type: "", documentation: "" });
        }
    }
    return syntax.positional.length > 0 || syntax.keywords.length > 0 || syntax.summary ? syntax : null;
}

function functionInfo(source: string, name: string, sourceTokens?: readonly Token[]): { body: string; params: Set<string> } | null {
    const tokens = sourceTokens ?? tokenize(source, { start: 0, end: source.length }, false, true);
    let defIdx = -1;
    let openIdx = -1;
    for (let i = 0; i + 2 < tokens.length; i++) {
        if (
            tokens[i].kind === TokenKind.Keyword &&
            tokens[i].text === "def" &&
            tokens[i + 1].kind === TokenKind.Name &&
            tokens[i + 1].text === name &&
            tokens[i + 2].kind === TokenKind.Operator &&
            tokens[i + 2].text === "("
        ) {
            defIdx = i;
            openIdx = i + 2;
            break;
        }
    }
    if (defIdx < 0 || openIdx < 0) return null;

    const closeIdx = findMatchingBracket(tokens, openIdx);
    if (closeIdx < 0) return null;
    const params = extractParameterNames(tokens, openIdx + 1, closeIdx);
    let colonIdx = -1;
    let colonOffset = -1;
    for (let i = closeIdx + 1; i < tokens.length; i++) {
        if (tokens[i].kind === TokenKind.Operator && tokens[i].text === ":") {
            colonIdx = i;
            colonOffset = tokens[i].end;
            break;
        }
        if (tokens[i].kind === TokenKind.Newline) break;
    }
    if (colonOffset < 0) return null;

    const defLineStart = source.lastIndexOf("\n", tokens[defIdx].start - 1) + 1;
    const baseIndent = tokens[defIdx].start - defLineStart;
    let bodyEnd = source.length;
    let afterNewline = false;
    for (let i = colonIdx + 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind === TokenKind.Newline) {
            afterNewline = true;
            continue;
        }
        if (token.kind === TokenKind.Indent || token.kind === TokenKind.Dedent || token.kind === TokenKind.End) continue;
        if (afterNewline) {
            afterNewline = false;
            const lineStart = source.lastIndexOf("\n", token.start - 1) + 1;
            if (token.start - lineStart <= baseIndent) {
                bodyEnd = lineStart;
                break;
            }
        }
    }
    return { body: source.slice(colonOffset, bodyEnd), params };
}

function extractParameterNames(tokens: readonly Token[], from: number, to: number): Set<string> {
    const params = new Set<string>();
    let depth = 0;
    let expectName = true;
    for (let i = from; i < to; i++) {
        const token = tokens[i];
        if (token.kind === TokenKind.Operator) {
            if ("([{".includes(token.text)) {
                depth++;
                expectName = false;
            } else if (")]}".includes(token.text)) {
                depth = Math.max(0, depth - 1);
            } else if (depth === 0 && token.text === ",") {
                expectName = true;
            } else if (depth === 0 && (token.text === ":" || token.text === "=")) {
                expectName = false;
            }
        } else if (depth === 0 && expectName && token.kind === TokenKind.Name) {
            params.add(token.text);
            expectName = false;
        }
    }
    return params;
}

// Reads `Args:` and `Keyword Args:` sections.
function readDocstring(text: string): StatementSyntax {
    const syntax: StatementSyntax = { summary: "", positional: [], keywords: [] };
    const summary: string[] = [];
    let section: StatementArgument[] | null = null;
    let last: StatementArgument | null = null;

    for (const line of text.split("\n").map((entry) => entry.trim())) {
        const header = SECTION.exec(line);
        const argument = section && ARGUMENT.exec(line);
        if (header) {
            section = header[1] ? syntax.keywords : syntax.positional;
            last = null;
        } else if (!line) {
            last = null;
        } else if (!section) {
            summary.push(line);
        } else if (argument) {
            last = { name: argument[1], type: (argument[2] ?? "").trim(), documentation: argument[3].trim() };
            section.push(last);
        } else if (last) {
            last.documentation = `${last.documentation} ${line}`.trim();
        }
    }

    syntax.summary = summary.join(" ");
    return syntax;
}
