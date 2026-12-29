import { Project } from "src/analysis/project";
import { StatementArgument, StatementSyntax } from "src/parser/statement-syntax";

import { Word } from "./source-context";

const DOTTED = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;

// Known keyword clauses for built-in Ren'Py statements.
const ENGINE_KEYWORDS: Record<string, string[]> = {
    play: ["fadein", "fadeout", "loop", "noloop", "if_changed", "volume"],
    queue: ["fadein", "loop", "noloop", "volume"],
    stop: ["fadeout"],
    voice: ["sustain"],
    "voice sustain": [],
    "show screen": ["with", "onlayer", "zorder", "as", "nopredict", "expression"],
    "call screen": ["with", "onlayer", "zorder", "as", "nopredict", "expression"],
    "hide screen": ["with", "onlayer"],
    "window show": [],
    "window hide": [],
};
const FLAGS = new Set(["loop", "noloop", "if_changed", "nopredict", "sustain"]);

interface StatementSlot {
    name: string;
    syntax: StatementSyntax;
    /** Active keyword argument name, if any. */
    awaiting: StatementArgument | null;
    /** Count of completed positional arguments. */
    positional: number;
    used: Set<string>;
}

/** Symbols defined directly in a store. */
export function storeMembers(project: Project, store: string): string[] {
    const prefix = `store:${store}.`;
    return [...project.allDefinitions.keys()]
        .filter((key) => key.startsWith(prefix) && !key.includes(".", prefix.length))
        .map((key) => key.slice(6))
        .sort((a, b) => a.localeCompare(b));
}

/** Store referenced by a parameter docstring type. */
export function argumentStore(project: Project, { type }: StatementArgument): string | null {
    return type && DOTTED.test(type) && storeMembers(project, type).length > 0 ? type : null;
}

export function takesValue(entry: StatementArgument): boolean {
    return entry.type !== "flag" && entry.type !== "none" && !FLAGS.has(entry.name);
}

/** Custom statement definition matching the start of a line. */
function statementAt(project: Project, words: Word[]): { name: string; syntax: StatementSyntax; size: number } | null {
    for (let size = Math.min(4, words.length); size > 0; size--) {
        const name = words
            .slice(0, size)
            .map(({ text }) => text)
            .join(" ");
        const statement = project.registry.statement(name);
        if (!statement) continue;
        const keywords = ENGINE_KEYWORDS[name] ?? ENGINE_KEYWORDS[words[0].text] ?? [];
        const engineSyntax = {
            summary: "",
            positional: [],
            keywords: keywords.map((keyword) => ({ name: keyword, type: "", documentation: "" })),
        };
        return { name, syntax: statement.syntax ?? engineSyntax, size };
    }
    return null;
}

/** The argument that follows the complete words of a statement. */
export function statementSlot(project: Project, words: Word[]): StatementSlot | null {
    const statement = statementAt(project, words);
    if (!statement) return null;
    const { name, syntax, size } = statement;
    const slot: StatementSlot = { name, syntax, awaiting: null, positional: 0, used: new Set() };
    for (const { text } of words.slice(size)) {
        const keyword = slot.awaiting ? undefined : syntax.keywords.find((entry) => entry.name === text);
        if (slot.awaiting) {
            slot.awaiting = null;
        } else if (keyword) {
            slot.used.add(text);
            if (takesValue(keyword)) slot.awaiting = keyword;
        } else {
            slot.positional++;
        }
    }
    return slot;
}
