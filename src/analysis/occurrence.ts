import { Span } from "src/parser/ast";
import { PythonMode } from "src/parser/python/python-errors";

export type SymbolKind = "label" | "screen" | "image" | "style" | "transform" | "character" | "variable" | "function" | "class" | "parameter";

/** `optional` names may be missing; a `qualifier` precedes another name. */
export type Role = "definition" | "write" | "reference" | "optional" | "qualifier";

/** One use of a name, such as `label:start` or `store:points`. */
export interface Occurrence extends Span {
    key: string;
    role: Role;
    kind: SymbolKind | null;
}

/** Range where local names shadow store variables. */
export interface LocalScope extends Span {
    /** Key by local name. */
    names: ReadonlyMap<string, string>;
    store: string;
}

export interface ClassDeclaration {
    key: string;
    /** Prefix of members, e.g. `member:path.name`. */
    path: string;
    bases: string[];
    members: ReadonlySet<string>;
    fields: Set<string>;
}

/** Name or call assigned to another name. */
export interface AssignedValue {
    key: string;
    /** Key of the assigned name or callee. */
    value: string;
    isCall: boolean;
}

interface PythonSpan extends Span {
    mode: PythonMode;
}

/** Definitions and references collected from one chunk of a script. */
export interface ChunkIndex {
    occurrences: Occurrence[];
    scopes: LocalScope[];
    /** Imported aliases from `from store import`. */
    aliases: [string, string][];
    classes: ClassDeclaration[];
    values: AssignedValue[];
    assigned: ReadonlySet<string>;
    python: PythonSpan[];
    translations: (Span & { text: string })[];
    dialogue: Span[];
    conditionalLabels: Set<string>;
    hasDynamicImages: boolean;
}
