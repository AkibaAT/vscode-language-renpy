import { Span } from "src/parser/ast";

import { SymbolKind } from "./occurrence";

type ScopeKind = "store" | "function" | "class";

let nextLocal = 0;

/** Lexical scope tracking bindings visible in Python code. */
export class Scope {
    private readonly bindings = new Map<string, { key: string; kind: SymbolKind }>();
    private readonly globals = new Set<string>();
    private readonly outer = new Set<string>();

    /** Creates a scope where `name` is the store path prefix or class path. */
    constructor(
        readonly kind: ScopeKind,
        readonly parent: Scope | null,
        readonly name: string,
        readonly span: Span
    ) {}

    static store(name = ""): Scope {
        return new Scope("store", null, name, { start: 0, end: 0 });
    }

    child(kind: "function" | "class", span: Span, name = ""): Scope {
        return new Scope(kind, this, name, span);
    }

    /** The names bound here, with their keys. */
    get names(): ReadonlyMap<string, string> {
        return new Map([...this.bindings].map(([name, { key }]) => [name, key]));
    }

    /** Path of the class that surrounds the code. */
    get enclosingClass(): string | null {
        return this.kind === "class" ? this.name : (this.parent?.enclosingClass ?? null);
    }

    get store(): string {
        return this.parent ? this.parent.store : this.name;
    }

    declareGlobal(name: string): void {
        this.globals.add(name);
        this.bindings.delete(name);
    }

    /** Marks a name as `nonlocal`. */
    declareNonlocal(name: string): void {
        this.outer.add(name);
        this.bindings.delete(name);
    }

    /** Declares a name that lives in this scope. */
    bind(name: string, kind: SymbolKind = "variable"): void {
        if (this.kind === "store" || this.globals.has(name) || this.outer.has(name) || this.bindings.has(name)) return;
        const key = this.kind === "class" ? `member:${this.name}.${name}` : `local:${nextLocal++}`;
        this.bindings.set(name, { key, kind });
    }

    /** Looks up a local binding by name, returning null if unbound. */
    local(name: string): { key: string; kind: SymbolKind } | null {
        if (this.globals.has(name)) return null;
        const own = this.bindings.get(name);
        if (own) return own;
        // Functions do not see names of the enclosing class.
        let { parent } = this;
        while (parent?.kind === "class") ({ parent } = parent);
        return parent?.local(name) ?? null;
    }

    storeKey(path: string): string {
        const { store } = this;
        return `store:${store ? `${store}.${path}` : path}`;
    }
}
