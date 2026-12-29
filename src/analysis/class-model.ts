import { AssignedValue, ChunkIndex, ClassDeclaration } from "./occurrence";
import { RecursiveCache } from "./recursive-cache";

/** A class, or an instance of one. */
export interface ClassValue {
    /** Index path for the class's members. */
    path: string;
    isInstance: boolean;
}

const RESOLVED = /^(?:store|local|member|super|result):/;

/** The path of a class with a given key. */
export function classPath(key: string): string {
    return key.startsWith("local:") ? key.replace(":", "-") : key.slice(key.indexOf(":") + 1);
}

/** Resolves class types and inherited members across the project. */
export class ClassModel {
    private readonly classes = new Map<string, ClassDeclaration[]>();
    private readonly values = new Map<string, AssignedValue[]>();
    private readonly paths = new Map<string, string>();
    private readonly cache = new RecursiveCache();

    /** Creates a class model using `follow` to replace imported names with their originals. */
    constructor(private readonly follow: (key: string) => string) {}

    add({ classes, values }: ChunkIndex): void {
        for (const declaration of classes) {
            append(this.classes, declaration.path, declaration);
            this.paths.set(declaration.key, declaration.path);
        }
        for (const value of values) append(this.values, value.key, value);
    }

    /** Resolves the target key that a dotted name leads to. */
    resolve(key: string): string {
        const isArgument = key.startsWith("argument:");
        if (!isArgument && !RESOLVED.test(key)) return key;
        return this.cache.get(`key ${key}`, key, () => (isArgument ? this.argument(key) : this.name(key)));
    }

    /** Returns candidate classes for a name. */
    valuesOf(key: string): ClassValue[] {
        const name = this.resolve(key);
        return this.cache.get<ClassValue[]>(`values ${name}`, [], () => this.computeValues(name));
    }

    private computeValues(name: string): ClassValue[] {
        const found: ClassValue[] = [];
        const path = this.paths.get(name);
        if (path !== undefined) found.push({ path, isInstance: false });
        for (const { value, isCall } of this.values.get(name) ?? []) {
            for (const target of this.valuesOf(value)) {
                if (isCall && target.isInstance) continue;
                const isInstance = isCall || target.isInstance;
                if (!found.some((other) => other.path === target.path && other.isInstance === isInstance))
                    found.push({ path: target.path, isInstance });
            }
        }
        return found.sort((a, b) => compare(a.path, b.path) || Number(a.isInstance) - Number(b.isInstance));
    }

    /** Returns the keys that declare the class with a given path. */
    keysOf(path: string): string[] {
        return [...new Set((this.classes.get(path) ?? []).map(({ key }) => key))];
    }

    /** Returns the key of a member, checking base classes in MRO order. */
    private member(path: string, name: string, order = this.order(path)): string | null {
        for (const owner of order) {
            const key = `member:${owner}.${name}`;
            const declarations = this.classes.get(owner) ?? [];
            if (declarations.some(({ members }) => members.has(name))) return key;
            if (declarations.some(({ fields }) => fields.has(name))) return key;
        }
        return null;
    }

    // Every member of a class by name, inherited ones included.
    members(path: string, order = this.order(path)): Map<string, string> {
        const found = new Map<string, string>();
        for (const owner of order) {
            for (const { members, fields } of this.classes.get(owner) ?? []) {
                for (const name of [...members, ...fields]) if (!found.has(name)) found.set(name, `member:${owner}.${name}`);
            }
        }
        return found;
    }

    // The classes above one, in the order Python asks them.
    bases(path: string): string[] {
        return this.order(path).slice(1);
    }

    private order(path: string): string[] {
        return this.cache.get(`order ${path}`, [path], () => this.computeOrder(path));
    }

    private computeOrder(path: string): string[] {
        const directBases: string[] = [];
        for (const base of (this.classes.get(path) ?? []).flatMap(({ bases }) => bases)) {
            for (const { path: owner, isInstance } of this.valuesOf(base)) {
                if (!isInstance && owner !== path && !directBases.includes(owner)) directBases.push(owner);
            }
        }
        if (directBases.length === 0) return [path];

        // Python C3 linearization: merge parent MROs and direct bases list.
        const sequences = [...directBases.map((base) => [...this.order(base)]), [...directBases]].filter((seq) => seq.length > 0);
        const result = [path];
        while (sequences.length > 0) {
            let head: string | null = null;
            for (const seq of sequences) {
                const candidate = seq[0];
                if (!sequences.some((other) => other.indexOf(candidate) > 0)) {
                    head = candidate;
                    break;
                }
            }
            // Fall back to first head on inconsistent/cyclic user hierarchies.
            const chosen = head ?? sequences[0][0];
            if (!result.includes(chosen)) result.push(chosen);
            for (let i = sequences.length - 1; i >= 0; i--) {
                const seq = sequences[i];
                for (let j = seq.length - 1; j >= 0; j--) if (seq[j] === chosen) seq.splice(j, 1);
                if (seq.length === 0) sequences.splice(i, 1);
            }
        }
        return result;
    }

    private argument(key: string): string {
        const colon = key.lastIndexOf(":");
        const callable = key.slice(key.indexOf(":") + 1, colon);
        if (!RESOLVED.test(callable)) return key;
        const target = this.resolve(callable);
        const aliased = this.valuesOf(target).find(({ isInstance }) => !isInstance);
        const path = aliased?.path ?? this.paths.get(target);
        const initializer = path === undefined ? null : this.member(path, "__init__");
        return `argument:${initializer ?? target}${key.slice(colon)}`;
    }

    private name(raw: string): string {
        if (raw.startsWith("result:")) return this.ofResult(raw) ?? raw;
        const key = this.follow(raw);
        const colon = key.indexOf(":");
        const parts = key.slice(colon + 1).split(".");
        if (parts.length === 1) return key;

        if (key.startsWith("super:")) {
            const size = this.ownerSize(parts);
            const path = parts.slice(0, size).join(".");
            const member = this.member(path, parts[size], this.bases(path));
            return (member && this.walk(member, parts.slice(size + 1))) ?? key;
        }
        if (key.startsWith("member:")) {
            const size = this.ownerSize(parts);
            const member = size > 0 ? this.member(parts.slice(0, size).join("."), parts[size]) : null;
            return (member && this.walk(member, parts.slice(size + 1))) ?? key;
        }
        for (let size = 1; size < parts.length; size++) {
            const owner = key.slice(0, colon + 1) + parts.slice(0, size).join(".");
            const found = this.walk(owner, parts.slice(size));
            if (found) return found;
        }
        return key;
    }

    // Resolves an attribute of the object produced by calling a class.
    private ofResult(key: string): string | null {
        const call = key.lastIndexOf("().");
        const [name, ...rest] = key.slice(call + 3).split(".");
        for (const { path, isInstance } of this.valuesOf(key.slice("result:".length, call))) {
            const member = isInstance ? null : this.member(path, name);
            const found = member && this.walk(member, rest);
            if (found) return found;
        }
        return null;
    }

    // Number of leading dotted segments identifying the owning class.
    private ownerSize(parts: string[]): number {
        let size = parts.length - 1;
        while (size > 0 && !this.classes.has(parts.slice(0, size).join("."))) size--;
        return size;
    }

    // Follows attribute names from the value of a key.
    private walk(key: string, names: string[]): string | null {
        let keys = new Set([key]);
        for (const name of names) {
            const paths = new Set([...keys].flatMap((owner) => this.valuesOf(owner)).map(({ path }) => path));
            keys = new Set([...paths].flatMap((path) => this.member(path, name) ?? []));
        }
        const [found] = keys;
        return found ?? null;
    }
}

function append<T>(map: Map<string, T[]>, key: string, value: T): void {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
}

function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}
