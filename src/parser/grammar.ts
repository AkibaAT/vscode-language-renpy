import tables from "./engine-tables.json";

export type BlockType = boolean | "possible" | "script" | "script-possible" | "atl" | "atl-possible" | "lex";

export interface DisplayableGrammar {
    /** Null when the number of positional arguments is unknown. */
    positional: number | null;
    takesChildren: boolean;
    takesOneChild: boolean;
    /** Null when any keyword may be valid. */
    keywords: ReadonlySet<string> | null;
}

interface DisplayableTable {
    positional: string[];
    children: number | string;
    keywords: string[];
    styles: string[];
    prefixedStyles: string[][];
}

export const engineStatements = tables.statements as Record<string, BlockType>;
/** Statements that Ren'Py translates along with the dialogue after them. */
export const translatableStatements: ReadonlySet<string> = new Set(tables.translatableStatements);
export const atlProperties: ReadonlySet<string> = new Set(tables.atlProperties);
const TEXTURE_UNIFORM = /^gl_texture_(?:wrap|scaling)_/;

/** Returns true for known ATL properties and dynamic shader uniform/texture prefixes. */
export function isAtlProperty(name: string): boolean {
    return atlProperties.has(name) || name.startsWith("u_") || TEXTURE_UNIFORM.test(name);
}

export const atlWarpers: ReadonlySet<string> = new Set(tables.atlWarpers);
export const screenKeywords: ReadonlySet<string> = new Set(tables.screenKeywords);
export const styleProperties: ReadonlySet<string> = new Set(
    tables.stylePrefixes.flatMap((prefix) => tables.styleProperties.map((property) => prefix + property))
);

/** Built-in names defined by Ren'Py itself. */
export const engineNames = {
    labels: new Set(tables.names.labels),
    screens: new Set(tables.names.screens),
    images: new Set(tables.names.images),
    variables: new Set(tables.names.variables),
    /** Known main-store symbols, including named stores. */
    store: new Set(tables.names.store),
};

/** Deprecated or discouraged API functions. */
export const obsoleteNames: ReadonlySet<string> = new Set(tables.obsolete);

/** Files that ship with the engine, relative to its scripts. */
export const engineFiles: ReadonlySet<string> = new Set(tables.files);

const displayables = new Map<string, DisplayableGrammar>();

export function engineDisplayableNames(): string[] {
    return Object.keys(tables.displayables);
}

export function engineDisplayable(name: string): DisplayableGrammar | undefined {
    const known = displayables.get(name);
    if (known || !Object.hasOwn(tables.displayables, name)) return known;

    const table = (tables.displayables as Record<string, DisplayableTable>)[name];
    const keywords = new Set(table.keywords);
    for (const prefix of tables.stylePrefixes) {
        for (const style of table.styles) keywords.add(prefix + style);
        for (const [outer, style] of table.prefixedStyles) keywords.add(outer + prefix + style);
    }

    const grammar = {
        positional: table.positional.length,
        takesChildren: table.children !== 0,
        takesOneChild: table.children === 1,
        keywords,
    };
    displayables.set(name, grammar);
    return grammar;
}

type Coverage = (name: string) => string[] | undefined;

const { compatible, prefixes, styles, transforms } = tables.conflicts;
const styleTable = new Map<string, string[]>(Object.entries(styles));
const transformTable = new Map<string, string[]>(Object.entries(transforms));

/** Earlier screen property overridden by `name`, if any. */
export function conflictingStyle(name: string, earlier: string[]): string | undefined {
    return conflicting(name, earlier, coveredStyles);
}

/** First Ren'Py version that reports a conflict for this screen property. */
export function styleConflictSince(name: string, other: string): string {
    return styleTable.has(name) || styleTable.has(other) ? "8.1.0" : "8.4.0";
}

/** Earlier transform property overridden by `name`, if any. */
export function conflictingTransform(name: string, earlier: string[]): string | undefined {
    const other = conflicting(name, earlier, (property) => transformTable.get(property));
    const isPair = other !== undefined && compatible.some((pair) => name !== other && pair.includes(name) && pair.includes(other));
    return isPair ? undefined : other;
}

function conflicting(name: string, earlier: string[], covered: Coverage): string | undefined {
    const sets = new Set([name, ...(covered(name) ?? [])]);
    return earlier.find((other) => [other, ...(covered(other) ?? [])].some((property) => sets.has(property)));
}

function coveredStyles(name: string): string[] | undefined {
    const known = styleTable.get(name);
    if (known) return known;
    const prefix = prefixes.find((start) => name.startsWith(start) && styleTable.has(name.slice(start.length)));
    if (!prefix) return undefined;
    return styleTable.get(name.slice(prefix.length))!.map((property) => prefix + property);
}
