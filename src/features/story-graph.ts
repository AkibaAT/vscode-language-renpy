import { Project, Script } from "src/analysis/project";
import { CallStatement, IfStatement, JumpStatement, MenuStatement, SayStatement, Span, Statement, StringLiteral } from "src/parser/ast";
import { Chunk } from "src/parser/document";
import { engineNames } from "src/parser/grammar";

import { steps } from "./calls";
import { isReturnLabel, nameOf } from "./declarations";

export interface StoryNode {
    id: string;
    /** `dynamic` represents a target computed at runtime. */
    kind: "label" | "menu" | "choice" | "screen" | "missing" | "dynamic";
    /** The name of a label or screen, or the text of a choice. */
    title: string;
    /** Prompt text of a menu node. */
    prompt: string | null;
    file: string;
    /** Counted from zero. */
    line: number;
    /** Words of dialogue in a label. */
    words: number;
    isStart: boolean;
    /** True if execution can terminate at this label. */
    isEnding: boolean;
    /** True if this label returns to a caller. */
    returns: boolean;
    /** True if reachable from an entry point. */
    isReachable: boolean;
    /** Direct entry kind for engine hooks or screen actions. */
    entry: "hook" | "screen" | null;
}

export interface StoryEdge {
    from: string;
    to: string;
    kind: "flow" | "jump" | "call" | "choice";
    /** Branch condition text, or null for unconditional edges. */
    condition: string | null;
}

export interface StoryGraph {
    nodes: StoryNode[];
    edges: StoryEdge[];
}

// Control-flow exit needing a fallthrough edge.
interface End {
    node: string;
    condition: string | null;
}

// Special lifecycle hook labels invoked directly by Ren'Py.
const HOOKS = ["after_load", "after_warp", "before_main_menu", "main_menu", "quit", "splashscreen"];
const START = "label:start";
const ELSE = "else";

export function storyGraph(project: Project): StoryGraph {
    return new StoryGraphBuilder(project).build();
}

class StoryGraphBuilder {
    private readonly nodes = new Map<string, StoryNode>();
    private readonly edges = new Map<string, StoryEdge & { conditions: Set<string> | null }>();
    private readonly choices = new Set<string>();
    private readonly returning = new Set<string>();
    private readonly missingPlaces = new Map<string, { file: string; line: number }>();
    private readonly labelsOfScreens: Map<string, Set<string>>;
    private label: StoryNode | null = null;
    private script!: Script;
    private chunk!: Chunk;

    constructor(private readonly project: Project) {
        this.labelsOfScreens = screenTargets(project);
    }

    build(): StoryGraph {
        for (const script of this.project.allScripts) {
            this.script = script;
            this.label = null;
            let ends: End[] = [];
            for (const chunk of script.document.chunks) {
                this.chunk = chunk;
                ends = this.walk(chunk.statements, ends);
            }
            ends.forEach(({ node }) => this.returning.add(node));
        }
        this.addMissing();
        this.markReachable();
        return {
            nodes: [...this.nodes.values()],
            edges: [...this.edges.values()].map(({ from, to, kind, conditions }) => {
                return { from, to, kind, condition: conditions && [...conditions].join(" or ") };
            }),
        };
    }

    // Follows statements from the given places and returns where they lead.
    private walk(statements: Statement[], start: End[]): End[] {
        let ends = start;
        for (const node of statements) {
            switch (node.kind) {
                case "label":
                    ends = this.walk(node.block, this.enterLabel(node.fullName, node, ends));
                    break;
                case "jump":
                case "call":
                    ends = this.jumpOrCall(node, ends);
                    break;
                case "return":
                    ends.forEach((end) => this.returning.add(end.node));
                    ends = [];
                    break;
                case "menu":
                    ends = this.menu(node, ends);
                    break;
                case "if":
                    ends = this.branches(node, ends);
                    break;
                case "while":
                    ends = distinct([...ends, ...this.walk(node.block, ends)]);
                    break;
                case "error":
                    ends = this.walk(node.block, ends);
                    break;
                case "say":
                    this.countWords(node);
                    break;
                case "python":
                    ends = this.python(node, ends);
                    break;
                case "user":
                    if (node.screen?.name) this.screen(node.screen.name.text, node, ends);
                    else this.names(node, ends);
                    ends = this.walk(node.block, ends);
                    break;
            }
        }
        return ends;
    }

    private jumpOrCall(node: JumpStatement | CallStatement, ends: End[]): End[] {
        const target = node.fullName ? `label:${node.fullName}` : node.expression && this.dynamic(node.expression);
        if (target) this.connect(ends, target, node.kind, this.locationOf(node));
        return node.kind === "jump" ? [] : ends;
    }

    private enterLabel(name: string | null, at: Span, ends: End[]): End[] {
        if (!name || isReturnLabel(`label:${name}`)) return ends;
        const id = `label:${name}`;
        this.connect(ends, id, "flow");
        this.label = this.nodes.get(id) ?? this.add(id, "label", name, at);
        return [{ node: id, condition: null }];
    }

    private menu(menu: MenuStatement, before: End[]): End[] {
        let ends = this.enterLabel(menu.fullName, menu, before);
        if (menu.say) this.countWords(menu.say);
        const captions = menu.items.filter(({ block }) => !block).map(({ label }) => label);
        const prompt = [...(menu.say ? [menu.say.what] : []), ...captions].map((text) => this.plain(text)).join("\n") || null;
        const items = menu.items.filter(({ block }) => block);
        if (!items.length || !ends.length) return ends;

        const [only] = ends;
        const isOpening = ends.length === 1 && !only.condition && this.nodes.get(only.node)?.kind === "label" && !this.choices.has(only.node);
        if (isOpening) {
            this.nodes.get(only.node)!.prompt = prompt;
        } else {
            const id = this.place("menu", menu);
            this.add(id, "menu", "Menu", menu).prompt = prompt;
            this.connect(ends, id, "flow");
            ends = [{ node: id, condition: null }];
        }
        this.choices.add(ends[0].node);

        const after: End[] = [];
        for (const { label, condition, block } of items) {
            const id = this.place("choice", label);
            this.add(id, "choice", this.plain(label), label);
            this.connect(condition ? given(ends, `if ${this.text(condition)}`) : ends, id, "choice");
            after.push(...this.walk(block!, [{ node: id, condition: null }]));
        }
        // Ren'Py skips a menu without available choices.
        if (items.every(({ condition }) => condition)) after.push(...given(ends, "if no choice is available"));
        return distinct(after);
    }

    private branches({ branches }: IfStatement, before: End[]): End[] {
        const results = branches.map(({ condition, block }) => {
            return this.walk(block, given(before, condition ? `if ${this.text(condition)}` : ELSE));
        });
        if (branches.every(({ condition }) => condition)) results.push(given(before, ELSE));
        const isKept = ({ node }: End) => results.every((ends) => ends.some((end) => end.node === node));
        const kept = before.filter(isKept);
        return distinct([...kept, ...results.flat().filter(({ node }) => !kept.some((end) => end.node === node))]);
    }

    private python(node: Span & { oneLine: boolean }, ends: End[]): End[] {
        this.names(node, ends);
        return node.oneLine && /^\$\s*renpy\.jump\s*\(/.test(this.text(node)) ? [] : ends;
    }

    // Adds edges for label targets referenced in Python.
    private names(node: Span, ends: End[]): void {
        const { source } = this.script.document;
        const nodeStart = this.chunk.start + node.start;
        for (const { key, role, start } of this.project.indexOf(this.script, this.chunk).occurrences) {
            if (role !== "reference" || !key.startsWith("label:") || start < node.start || start >= node.end) continue;
            const at = this.chunk.start + start;
            const prefix = source.slice(nodeStart, at);
            const isCall = /\bcall\w*\s*\([^)]*$/i.test(prefix);
            this.connect(ends, key, isCall ? "call" : "jump", this.locationOf({ start, end: start }));
        }
    }

    private screen(name: string, at: Span, ends: End[]): void {
        const id = `screen:${name}`;
        const labels = this.labelsOfScreens.get(id);
        if (!labels?.size) return;
        if (!this.nodes.has(id)) {
            const [definition] = this.project.lookup(id);
            const node = this.add(id, "screen", name, at);
            if (definition) {
                node.file = definition.script.path;
                node.line = definition.script.document.positionAt(definition.chunk.start + definition.occurrence.start).line;
            }
            labels.forEach((label) => this.connect([{ node: id, condition: null }], label, "choice"));
        }
        this.connect(ends, id, "flow");
    }

    private dynamic(expression: Span): string {
        const title = this.text(expression);
        const id = `dynamic:${title}`;
        if (!this.nodes.has(id)) this.add(id, "dynamic", title, expression);
        return id;
    }

    private locationOf(at: Span): { file: string; line: number } {
        return { file: this.script.path, line: this.script.document.positionAt(this.chunk.start + at.start).line };
    }

    private connect(ends: End[], to: string, kind: StoryEdge["kind"], at?: { file: string; line: number }): void {
        if (at && !this.missingPlaces.has(to)) this.missingPlaces.set(to, at);
        for (const { node: from, condition } of ends) {
            const key = JSON.stringify([from, to, kind]);
            const edge = this.edges.get(key);
            if (!edge) this.edges.set(key, { from, to, kind, condition: null, conditions: condition === null ? null : new Set([condition]) });
            else if (condition === null) edge.conditions = null;
            else edge.conditions?.add(condition);
        }
    }

    private add(id: string, kind: StoryNode["kind"], title: string, at: Span): StoryNode {
        const { line } = this.script.document.positionAt(this.chunk.start + at.start);
        const state = { words: 0, isStart: id === START, isEnding: false, returns: false, isReachable: false, entry: null };
        const node = { id, kind, title, prompt: null, file: this.script.path, line, ...state };
        this.nodes.set(id, node);
        return node;
    }

    private addMissing(): void {
        for (const [key, { from, to }] of this.edges) {
            if (this.nodes.has(to)) continue;
            const name = nameOf(to);
            if (engineNames.labels.has(name)) {
                this.edges.delete(key);
                continue;
            }
            const { file, line } = this.missingPlaces.get(to) ?? this.nodes.get(from)!;
            this.nodes.set(to, {
                id: to,
                kind: "missing",
                title: name,
                prompt: null,
                file,
                line,
                words: 0,
                isStart: false,
                isEnding: false,
                returns: false,
                isReachable: true,
                entry: null,
            });
        }
    }

    private markReachable(): void {
        const next = new Map<string, StoryEdge[]>();
        const incoming = new Set<string>();
        for (const edge of this.edges.values()) {
            next.set(edge.from, [...(next.get(edge.from) ?? []), edge]);
            incoming.add(edge.to);
        }
        const reach = (roots: string[], follows: (edge: StoryEdge) => boolean): Set<string> => {
            const seen = new Set(roots);
            for (const id of seen) next.get(id)?.forEach((edge) => follows(edge) && seen.add(edge.to));
            return seen;
        };

        const hookIds = new Set(HOOKS.map((name) => `label:${name}`));
        const shown = new Set([...this.nodes.keys()].filter((id) => id.startsWith("screen:")));
        const screenEntries = new Set<string>();
        this.labelsOfScreens.forEach((labels, screen) => {
            if (!shown.has(screen)) labels.forEach((label) => screenEntries.add(label));
        });

        const baseEntries = this.entries();
        const dynamicJump = this.dynamicTargets(false);
        const dynamicAny = this.dynamicTargets(true);
        const story = reach([START, ...baseEntries, ...dynamicJump], ({ kind }) => kind !== "call");
        const reachable = reach([START, ...baseEntries, ...dynamicAny, ...hookIds], () => true);
        for (const node of this.nodes.values()) {
            node.isReachable = reachable.has(node.id);
            const isDone = this.returning.has(node.id);
            node.isEnding = isDone && story.has(node.id);
            node.returns = isDone && !node.isEnding;
            if (node.kind === "label") {
                if (hookIds.has(node.id)) node.entry = "hook";
                else if (!node.isStart && !incoming.has(node.id) && screenEntries.has(node.id)) node.entry = "screen";
            }
        }
    }

    // Labels that screens and functions outside the story lead to.
    private entries(): string[] {
        const found: string[] = [];
        const shown = new Set([...this.nodes.keys()].filter((id) => id.startsWith("screen:")));
        this.labelsOfScreens.forEach((labels, screen) => !shown.has(screen) && found.push(...labels));
        for (const script of this.project.allScripts) {
            for (const chunk of script.document.chunks) {
                if (chunk.statements[0]?.kind !== "init" && chunk.statements[0]?.kind !== "python") continue;
                for (const { key, role } of this.project.indexOf(script, chunk).occurrences) {
                    if (role === "reference" && key.startsWith("label:")) found.push(key);
                }
            }
        }
        return found;
    }

    // Candidate labels for dynamic jump (or call) expressions.
    private dynamicTargets(includeCalls: boolean): string[] {
        const edges = [...this.edges.values()];
        if (!edges.some(({ to, kind }) => to.startsWith("dynamic:") && (includeCalls || kind !== "call"))) return [];
        const targets = new Set(edges.map(({ to }) => to));
        return [...this.nodes.keys()].filter((id) => id.startsWith("label:") && !targets.has(id));
    }

    private countWords({ what }: SayStatement): void {
        if (this.label) this.label.words += this.plain(what).split(/\s+/).filter(Boolean).length;
    }

    private place(kind: string, { start }: Span): string {
        return `${kind}:${this.script.path}:${this.chunk.start + start}`;
    }

    private text({ start, end }: Span): string {
        return this.script.document.source
            .slice(this.chunk.start + start, this.chunk.start + end)
            .replace(/\s+/g, " ")
            .trim();
    }

    // A string without quotes, escapes and text tags.
    private plain(literal: StringLiteral): string {
        const quoted = this.text(literal);
        const body = quoted.replace(/^\w*("""|'''|["'`])([^]*)\1$/, "$2");
        return body
            .replace(/\{\{|\{[^{}]*\}/g, (tag) => (tag === "{{" ? "{" : ""))
            .replace(/\\(.)/g, (_, character: string) => (character === "n" ? " " : character))
            .trim();
    }
}

function addToSet(map: Map<string, Set<string>>, key: string, value: string): void {
    let set = map.get(key);
    if (!set) {
        set = new Set();
        map.set(key, set);
    }
    set.add(value);
}

// The labels that each screen leads to, through the screens it uses too.
function screenTargets(project: Project): Map<string, Set<string>> {
    const targets = new Map<string, Set<string>>();
    for (const { from, to } of steps(project)) {
        if (from.startsWith("screen:") && !isReturnLabel(to)) addToSet(targets, from, to);
    }
    const labels = new Map<string, Set<string>>();
    for (const screen of targets.keys()) {
        const seen = new Set([screen]);
        for (const id of seen) targets.get(id)?.forEach((target) => seen.add(target));
        labels.set(screen, new Set([...seen].filter((id) => id.startsWith("label:"))));
    }
    return labels;
}

function given(ends: End[], condition: string): End[] {
    return ends.map((end) => ({ node: end.node, condition: end.condition ? `${end.condition}, ${condition}` : condition }));
}

function distinct(ends: End[]): End[] {
    const always = new Set(ends.filter(({ condition }) => condition === null).map(({ node }) => node));
    const found = new Map<string, End>();
    for (const end of ends) if (end.condition === null || !always.has(end.node)) found.set(JSON.stringify([end.node, end.condition]), end);
    return [...found.values()];
}
