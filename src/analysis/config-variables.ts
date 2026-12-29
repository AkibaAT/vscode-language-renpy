import { Name, Span, Statement } from "src/parser/ast";
import { TokenKind } from "src/parser/python/tokenizer";

import { readPythonLines } from "./python-indexer";

/** Value assigned to a `config` variable in a script. */
export interface ConfigVariable {
    name: string;
    /** Start offset of the statement. */
    start: number;
    value: string;
    isAddition: boolean;
    phase: "early" | "define" | "init";
    /** Effective init priority (including `init offset`). */
    priority: number;
}

interface PlacedVariable extends ConfigVariable {
    path: string;
}

// Config flags applied immediately when `define` is parsed.
const DEFINED_EARLY = new Set([
    "allow_duplicate_labels",
    "check_conflicting_properties",
    "check_translate_none",
    "keyword_after_python",
    "munge_in_strings",
    "tlid_only_considers_say",
]);

/** Returns init-time `config` assignments found in a chunk. */
export function findConfigVariables(source: string, statements: Statement[], isRenPython = false): ConfigVariable[] {
    const found: ConfigVariable[] = [];
    if (!source.includes("config")) return found;
    const slice = ({ start, end }: Span) =>
        readPythonLines(source, start, end)
            .flatMap(({ tokens }) => tokens)
            .map((token) => source.slice(token.start, token.end))
            .join(" ")
            .trim();
    const configName = (path: Name[]): string | null => {
        if (path.length === 2 && path[0].text === "config") return path[1].text;
        if (path.length === 3 && path[0].text === "store" && path[1].text === "config") return path[2].text;
        return null;
    };
    const own = (priority: number, name: Name | null) => priority + (name ? Number(name.text) || 0 : 0);

    const visit = (list: Statement[], priority: number, isInit: boolean) => {
        for (const node of list) {
            const { start } = node;
            if (node.kind === "init") {
                visit(node.block, own(priority, node.priority), true);
            } else if (node.kind === "if") {
                // Only inspect top-level/init conditionals, never runtime label/screen bodies.
                if (isInit || node.compileTime) node.branches.forEach(({ block }) => visit(block, priority, isInit));
            } else if (node.kind === "translate" && !node.identifier && node.language?.text === "None") {
                visit(node.block, priority, true);
            } else if (node.kind === "define" && node.value && !node.index) {
                const name = configName(node.path);
                if (!name) continue;
                found.push({
                    name,
                    start,
                    value: slice(node.value),
                    isAddition: node.operator === "+=",
                    phase: "define",
                    priority: own(priority, node.priority),
                });
            } else if (node.kind === "python" && node.code && (node.early || isInit || isRenPython)) {
                const phase = node.early ? "early" : "init";
                const inConfig = node.store?.text === "config" || node.store?.text === "store.config";
                const lines = readPythonLines(source, node.code.start, node.code.end);
                let skipIndent: number | null = null;
                for (const { indent, tokens } of lines) {
                    if (tokens.length === 0) continue;
                    if (skipIndent !== null) {
                        if (indent > skipIndent) continue;
                        skipIndent = null;
                    }
                    const first = tokens[0].text;
                    if (first === "def" || first === "class" || (first === "async" && tokens[1]?.text === "def")) {
                        skipIndent = indent;
                        continue;
                    }
                    let name: string | null = null;
                    let opIndex = -1;
                    if (
                        tokens.length >= 5 &&
                        tokens[0].kind === TokenKind.Name &&
                        tokens[0].text === "config" &&
                        tokens[1].kind === TokenKind.Operator &&
                        tokens[1].text === "." &&
                        tokens[2].kind === TokenKind.Name
                    ) {
                        name = tokens[2].text;
                        opIndex = 3;
                    } else if (
                        tokens.length >= 7 &&
                        tokens[0].kind === TokenKind.Name &&
                        tokens[0].text === "store" &&
                        tokens[1].kind === TokenKind.Operator &&
                        tokens[1].text === "." &&
                        tokens[2].kind === TokenKind.Name &&
                        tokens[2].text === "config" &&
                        tokens[3].kind === TokenKind.Operator &&
                        tokens[3].text === "." &&
                        tokens[4].kind === TokenKind.Name
                    ) {
                        name = tokens[4].text;
                        opIndex = 5;
                    } else if (inConfig && tokens.length >= 3 && tokens[0].kind === TokenKind.Name) {
                        name = tokens[0].text;
                        opIndex = 1;
                    }
                    const isMethodAppend =
                        name &&
                        opIndex >= 0 &&
                        tokens.length >= opIndex + 4 &&
                        tokens[opIndex].kind === TokenKind.Operator &&
                        tokens[opIndex].text === "." &&
                        tokens[opIndex + 1].kind === TokenKind.Name &&
                        (tokens[opIndex + 1].text === "append" || tokens[opIndex + 1].text === "extend") &&
                        tokens[opIndex + 2].kind === TokenKind.Operator &&
                        tokens[opIndex + 2].text === "(" &&
                        tokens[tokens.length - 1].kind === TokenKind.Operator &&
                        tokens[tokens.length - 1].text === ")";
                    if (isMethodAppend && name) {
                        const value = tokens
                            .slice(opIndex + 3, tokens.length - 1)
                            .map((token) => source.slice(token.start, token.end))
                            .join(" ")
                            .trim();
                        if (value) {
                            found.push({
                                name,
                                start: tokens[0].start,
                                value,
                                isAddition: true,
                                phase,
                                priority: node.early ? -1e9 : priority,
                            });
                        }
                        continue;
                    }
                    if (
                        !name ||
                        opIndex < 0 ||
                        tokens.length <= opIndex + 1 ||
                        tokens[opIndex].kind !== TokenKind.Operator ||
                        (tokens[opIndex].text !== "=" && tokens[opIndex].text !== "+=")
                    ) {
                        continue;
                    }
                    const value = tokens
                        .slice(opIndex + 1)
                        .map((token) => source.slice(token.start, token.end))
                        .join(" ")
                        .trim();
                    found.push({
                        name,
                        start: tokens[0].start,
                        value,
                        isAddition: tokens[opIndex].text === "+=",
                        phase,
                        priority: node.early ? -1e9 : priority,
                    });
                }
            }
        }
    };
    visit(statements, 0, false);
    return found;
}

/** The `config` variables of a game at each stage of its start. */
export class ConfigVariables {
    /** Expects assignments sorted in Ren'Py load order. */
    constructor(private readonly variables: PlacedVariable[]) {}

    /** Returns the effective value while loading the given file and offset. */
    whileReading(name: string, path: string, offset = 0): string | undefined {
        const target = path.replaceAll("\\", "/");
        const isEarlier = (variable: PlacedVariable) => {
            const varPath = variable.path.replaceAll("\\", "/");
            return varPath < target || (varPath === target && variable.start < offset);
        };
        return this.read(name).findLast(isEarlier)?.value;
    }

    /** Returns the final value after all scripts have been parsed. */
    afterLoading(name: string): string | undefined {
        return this.read(name).at(-1)?.value;
    }

    /** Raw config value expressions that apply at runtime, starting from the last non-additive assignment or `initial`. */
    whileRunning(name: string, initial: string): string[] {
        const all = this.variables.filter((variable) => variable.name === name);
        const ordered = [...all].sort((a, b) => {
            const left = a.path.replaceAll("\\", "/");
            const right = b.path.replaceAll("\\", "/");
            return (
                Number(a.phase !== "early") - Number(b.phase !== "early") ||
                a.priority - b.priority ||
                (left < right ? -1 : left > right ? 1 : a.start - b.start)
            );
        });
        const last = ordered.findLastIndex(({ isAddition }) => !isAddition);
        const values = ordered.slice(Math.max(0, last)).map(({ value }) => value);
        return last < 0 ? [initial, ...values] : values;
    }

    private read(name: string): PlacedVariable[] {
        const applies = ({ phase }: ConfigVariable) => phase === "early" || (phase === "define" && DEFINED_EARLY.has(name));
        return this.variables.filter((variable) => variable.name === name && applies(variable));
    }
}
