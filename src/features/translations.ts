import { createHash } from "node:crypto";

import { basename, comparePaths, Project, Script } from "src/analysis/project";
import { Arguments, SayStatement, Statement, StringLiteral, UserStatement } from "src/parser/ast";
import { childBlocks } from "src/parser/walk";
import { DialogueEntry, TranslationReport } from "src/utilities/translation-stubs";

export type { DialogueEntry, TranslationReport };

const PARAGRAPH = "\n\n";
// A string, or a word that Ren'Py renames for each file.
const STRING_OR_PRIVATE = /("""|'''|["'`])(?:\\.|(?!\1).)*\1|(?<![\p{L}\p{N}_])__(?:(?!__)[\p{L}\p{N}_])+(?![\p{L}\p{N}_])/gsu;
const PRIVATE = /(?<![\p{L}\p{N}_])__((?:(?!__)[\p{L}\p{N}_])+)(?![\p{L}\p{N}_])/gu;
const INTERPOLATED_PRIVATE = /(\.|\[+)__([\p{L}\p{N}_]+)/gu;

/** Per-language translation coverage statistics. */
export function translationCoverage(project: Project): TranslationReport {
    const taken = new Set<string>();
    const alternates = new Map<string, string>();
    const allEntries = new Map<string, DialogueEntry>();
    const translated = new Map<string, Set<string>>();
    for (const script of [...project.allScripts].sort((a, b) => comparePaths(a.path, b.path))) {
        for (const entry of dialogueEntries(script, taken, identifierRules(project, script), alternates)) {
            if (!allEntries.has(entry.id)) allEntries.set(entry.id, entry);
        }
        const { source } = script.document;
        for (const chunk of script.document.chunks) {
            const text = source.slice(chunk.start, chunk.end);
            for (const node of chunk.statements) {
                if (node.kind !== "translate" || !node.language || !node.identifier) continue;
                const language = node.language.text;
                if (language === "None") continue;
                let known = translated.get(language);
                if (!known) {
                    known = new Set();
                    translated.set(language, known);
                }
                const hasText = hasTranslatedSay(node.block, text);
                if (hasText) known.add(node.identifier.text);
            }
        }
    }
    const entries: Record<string, DialogueEntry> = {};
    const ids = [...allEntries.keys()];
    const languages = [...translated].map(([language, known]) => {
        const missing = ids.filter((identifier) => {
            if (known.has(identifier)) return false;
            const alt = alternates.get(identifier);
            return !alt || !known.has(alt);
        });
        for (const id of missing) {
            const entry = allEntries.get(id);
            if (entry) entries[id] = entry;
        }
        return { language, translated: allEntries.size - missing.length, missing };
    });
    return { total: allEntries.size, languages, entries };
}

function hasTranslatedSay(statements: Statement[], text: string): boolean {
    for (const child of statements) {
        if (
            child.kind === "say" &&
            spoken(text.slice(child.what.start, child.what.end), child.what, PARAGRAPH).some((part) => part.trim().length > 0)
        ) {
            return true;
        }
        for (const block of childBlocks(child)) {
            if (hasTranslatedSay(block, text)) return true;
        }
    }
    return false;
}

/** Translation ID calculation options for the project's Ren'Py version. */
interface IdentifierRules {
    /** Predicate for custom statements included in translation IDs. */
    isTranslatable: (node: UserStatement) => boolean;
    /** True if private variables are munged outside interpolation brackets. */
    renamesInText: boolean;
}

export function identifierRules(project: Project, { path }: Script): IdentifierRules {
    const { config, engineVersion, registry } = project;
    const isBefore = (release: string) => engineVersion?.isBefore(release) ?? false;
    // Ren'Py 8.5.1 to 8.5.3 have this setting but ignore it.
    const countsStatements = isBefore("8.5.1") || (!isBefore("8.6.0") && config.whileReading("tlid_only_considers_say", path) === "False");
    return {
        isTranslatable: ({ name }) => countsStatements && (registry.statement(name)?.isTranslatable ?? false),
        renamesInText: !isBefore("8.3.0") && config.whileReading("munge_in_strings", path) !== "False",
    };
}

/** Computes Ren'Py translation IDs for a script's dialogue entries. */
export function dialogueIdentifiers(script: Script, taken: Set<string>, rules: IdentifierRules): string[] {
    return dialogueEntries(script, taken, rules).map(({ id }) => id);
}

/** Collects dialogue entries and their computed Ren'Py translation IDs. */
function dialogueEntries(script: Script, taken: Set<string>, rules: IdentifierRules, alternates?: Map<string, string>): DialogueEntry[] {
    return new Identifiers(script, taken, rules, alternates).run();
}

class Identifiers {
    private readonly found: DialogueEntry[] = [];
    private readonly explicit = new Set<string>();
    private label: string | null = null;
    private alternate: string | null = null;
    private paragraph = PARAGRAPH;
    private text = "";
    private chunkStart = 0;
    // Lines before the next say that share its identifier.
    private group: string[] = [];
    private readonly privatePrefix: string;

    constructor(
        private readonly script: Script,
        private readonly taken: Set<string>,
        private readonly rules: IdentifierRules,
        private readonly alternates?: Map<string, string>
    ) {
        this.privatePrefix = `_m1_${privateName(script.path)}__`;
    }

    run(): DialogueEntry[] {
        const { source, chunks } = this.script.document;
        const each = (visit: (statements: Statement[]) => void) => {
            for (const { start, end, statements } of chunks) {
                this.chunkStart = start;
                this.text = source.slice(start, end);
                visit(statements);
            }
        };
        each((statements) => this.collectExplicit(statements));
        each((statements) => this.visit(statements));
        return this.found;
    }

    private collectExplicit(statements: Statement[]): void {
        for (const node of statements) {
            if (node.kind === "say" && node.identifier) this.explicit.add(this.rename(node.identifier.text));
            childBlocks(node).forEach((block) => this.collectExplicit(block));
        }
    }

    private visit(statements: Statement[]): void {
        for (const node of statements) {
            if (node.kind === "user" && this.rules.isTranslatable(node)) {
                this.group.push(this.line(node));
                continue;
            }
            // Ren'Py puts the question of a menu before it.
            const isQuestion = node.kind === "menu" && node.say && !node.name;
            if (node.kind !== "say" && !isQuestion) this.group = [];
            if (node.kind === "translate" || node.kind === "translate strings") continue;
            if (node.kind === "directive" && node.name === "rpy monologue") this.setParagraph(this.slice(node.value));
            if (node.kind === "label" && !node.hide) this.enter(node.fullName && this.rename(node.fullName));
            if (node.kind === "menu") this.enter(node.fullName && this.rename(node.fullName));
            if (node.kind === "say") this.say(node);
            for (const block of childBlocks(node)) {
                this.visit(block);
                this.group = [];
            }
        }
    }

    private setParagraph(mode: string): void {
        this.paragraph = mode === "single" ? "\n" : mode === "none" ? "" : PARAGRAPH;
    }

    private enter(label: string | null): void {
        if (!label) return;
        if (label.startsWith("_")) {
            this.alternate = label;
        } else {
            this.label = label;
            this.alternate = null;
        }
    }

    private say(node: SayStatement): void {
        for (const text of spoken(this.slice(node.what), node.what, this.paragraph)) {
            const code = this.code(node, text);
            const digest = createHash("md5")
                .update([...this.group, code].map((line) => `${line}\r\n`).join(""))
                .digest("hex")
                .slice(0, 8);
            this.group = [];
            const main = this.unique(this.label, digest);
            const alternate = this.alternate && this.unique(this.alternate, digest);
            const identifier = node.identifier ? this.rename(node.identifier.text) : main;
            const fallback = alternate ?? (node.identifier ? main : null);
            this.taken.add(identifier);
            if (fallback) {
                this.taken.add(fallback);
                if (fallback !== identifier && !this.alternates?.has(identifier)) this.alternates?.set(identifier, fallback);
            }
            const line = this.script.document.positionAt(this.chunkStart + node.start).line;
            const who = node.who ? this.slice(node.who) : null;
            const prefix = this.prefix(node).join(" ");
            const stub = this.stub(node);
            const entry: DialogueEntry = { id: identifier, path: this.script.path, line, who, prefix, text, code };
            const defaultStub = prefix ? `${prefix} ""` : '""';
            if (stub !== defaultStub) entry.stub = stub;
            this.found.push(entry);
        }
    }

    private unique(label: string | null, digest: string): string {
        const base = label === null ? digest : `${label.replaceAll(".", "_")}_${digest}`;
        let identifier = base;
        for (let count = 1; this.taken.has(identifier) || this.explicit.has(identifier); count++) identifier = `${base}_${count}`;
        return identifier;
    }

    private prefix(node: SayStatement): string[] {
        const names = (list: { text: string }[]) => list.map((name) => this.rename(name.text));
        return [
            ...(node.who ? [this.slice(node.who)] : []),
            ...names(node.attributes),
            ...(node.temporaryAttributes.length > 0 ? ["@", ...names(node.temporaryAttributes)] : []),
        ];
    }

    // Formats a say statement into the canonical code form Ren'Py hashes.
    private code(node: SayStatement, text: string): string {
        return [
            ...this.prefix(node),
            quote(text),
            ...(node.interact ? [] : ["nointeract"]),
            ...(node.identifier ? ["id", this.rename(node.identifier.text)] : []),
            ...(node.arguments ? [this.arguments(node.arguments)] : []),
            ...(node.with ? ["with", this.slice(node.with)] : []),
        ].join(" ");
    }

    // Formats an empty translation stub matching Ren'Py's `Say.get_code(empty_filter)`.
    private stub(node: SayStatement): string {
        return [
            ...this.prefix(node),
            '""',
            ...(node.interact ? [] : ["nointeract"]),
            ...(node.arguments ? [this.arguments(node.arguments)] : []),
            ...(node.with ? ["with", this.slice(node.with)] : []),
        ].join(" ");
    }

    private arguments({ items }: Arguments): string {
        return `(${items.map(({ star, name, value }) => (name ? `${this.rename(name.text)}=` : star) + this.slice(value)).join(", ")})`;
    }

    // Preserved statement text including trailing whitespace.
    private line({ start, rest }: UserStatement): string {
        const spaces = /^ */.exec(this.text.slice(rest.end))![0];
        return this.rename(this.text.slice(start, rest.end)) + spaces;
    }

    private slice(span: { start: number; end: number } | null): string {
        return span ? this.rename(this.text.slice(span.start, span.end).trim()) : "";
    }

    // Names starting with two underscores are file-private in Ren'Py.
    private rename(code: string): string {
        if (!code.includes("__")) return code;
        return code.replace(STRING_OR_PRIVATE, (found, opening?: string) =>
            opening ? this.renameInText(found) : this.privatePrefix + found.slice(2)
        );
    }

    private renameInText(text: string): string {
        if (this.rules.renamesInText) return text.replace(PRIVATE, `${this.privatePrefix}$1`);
        if (!text.includes("[__")) return text;
        return text.replace(INTERPOLATED_PRIVATE, (found, opening: string, name: string) =>
            opening.length % 2 === 0 || name.includes("__") ? found : opening + this.privatePrefix + name
        );
    }
}

// Munge prefix derived from the script filename.
function privateName(path: string): string {
    return basename(path)
        .replace(/_ren\.py$|\.[^.]*$/, "")
        .replaceAll(" ", "_")
        .replace(/[^a-zA-Z0-9_]/gu, (char) => `0x${char.codePointAt(0)!.toString(16)}`);
}

function quote(text: string): string {
    return `"${text
        .replace(/\\/g, "\\\\")
        .replace(/\n/g, "\\n")
        .replace(/"/g, '\\"')
        .replace(/(?<= ) /g, "\\ ")}"`;
}

// The lines of dialogue in a string, with escapes resolved.
function spoken(source: string, literal: Pick<StringLiteral, "raw" | "triple">, paragraph: string): string[] {
    const size = literal.triple ? 3 : 1;
    const text = source.replace(/^[rR]/, "").slice(size, -size).replace(/\r\n/g, "\n");
    if (literal.raw) return [text];
    if (!literal.triple) return [unescape(text.replace(/[ \n]+/g, " "))];
    const lines = text.replace(/ *\n */g, "\n");
    return (paragraph ? lines.split(paragraph) : [lines])
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => unescape(part.replace(paragraph ? /[ \n]+/g : / +/g, " ")));
}

function unescape(text: string): string {
    return text.replace(/\\(u([0-9a-fA-F]{1,4})|[^\n])/g, (_match, escaped: string, code: string | undefined) => {
        if ("{[%".includes(escaped)) return escaped + escaped;
        if (escaped === "n") return "\n";
        return code ? String.fromCharCode(parseInt(code, 16)) : escaped;
    });
}
