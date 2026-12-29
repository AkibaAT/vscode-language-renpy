import { IssueCode, Span } from "src/parser/ast";
import { Chunk, Position, ScriptDocument } from "src/parser/document";
import { EngineVersion } from "src/parser/engine-version";
import { engineNames } from "src/parser/grammar";
import { PYTHON_KEYWORDS } from "src/parser/python/constants";
import { StatementRegistry } from "src/parser/statement-registry";
import { IMAGE_EXT_REGEX } from "src/utilities/media-extensions";

import { indexChunk } from "./chunk-indexer";
import { ClassModel, ClassValue } from "./class-model";
import { ConfigVariable, ConfigVariables, findConfigVariables } from "./config-variables";
import { ChunkIndex, Occurrence } from "./occurrence";

export interface Range {
    start: Position;
    end: Position;
}

export interface Location extends Range {
    path: string;
}

export interface Problem extends Range {
    message: string;
    severity: "error" | "warning";
    code:
        | IssueCode
        | "tab"
        | "python-syntax"
        | "undefined-label"
        | "undefined-screen"
        | "undefined-image"
        | "duplicate-label"
        | "engine-version"
        | "property-conflict"
        | "late-property"
        | "undefined-name"
        | "wrong-arguments"
        | "file-name"
        | "reserved-name"
        | "obsolete"
        | "undefined-variable";
}

export interface Edit extends Location {
    text: string;
}

interface RenameResult {
    edits: Edit[];
    /** Dialogue lines out of sync with their translations. */
    changedDialogue: number;
}

/** Error thrown when a requested rename cannot be performed safely. */
export class RenameError extends Error {}

/** Symbol occurrence paired with its owning script and chunk. */
export interface Found {
    script: Script;
    chunk: Chunk;
    index: ChunkIndex;
    occurrence: Occurrence;
}

export interface Script {
    path: string;
    document: ScriptDocument;
}

interface TextChange {
    /** Null replaces the whole text. */
    range: Range | null;
    text: string;
}

const IDENTIFIER = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const IMAGE = IMAGE_EXT_REGEX;
const MANAGED_STORES = /^store:(?:config|build|style|preferences|_preferences|renpy|layout|ui|im)\./;
const SPECIAL_LABELS = new Set(
    "start quit after_load splashscreen before_main_menu main_menu game_menu after_warp hide_windows save_screen load_screen preferences_screen".split(
        " "
    )
);
const SPECIAL_SCREENS = new Set(
    "say choice input nvl notify skip_indicator ctc main_menu game_menu navigation save load preferences confirm history about help bubble".split(" ")
);

/** Holds the parsed scripts of a single game and tracks shared definitions, references, classes, and media files. */
export class Project {
    /** True when some scripts are only present in compiled form. */
    hasHiddenScripts = false;
    /** True for the scripts that ship with Ren'Py. */
    isEngine = false;
    /** True when some files are packed in archives. */
    hasArchives = false;
    /** Detected Ren'Py version that built a distributed game, if present. */
    buildVersion: EngineVersion | null = null;
    readonly registry = new StatementRegistry();
    /** Media files, by their path inside the game directory. */
    readonly files = new Map<string, string>();
    private lowerFiles: Map<string, { name: string; path: string }> | null = null;
    private readonly scripts = new Map<string, Script>();
    private version: EngineVersion | null = null;
    private images: Map<string, string> | null = null;
    private imageDirectories = "";
    private readonly directories = new Map<"image" | "audio", string[]>();
    private hasCheckedImages = false;
    private variables: ConfigVariables | null = null;
    private readonly variablesOf = new WeakMap<Chunk["statements"], ConfigVariable[]>();
    private indexes = new WeakMap<Chunk["statements"], ChunkIndex>();
    private interpolatesFields: boolean | null = null;
    private indexesFields = false;
    private definitions: Map<string, Found[]> | null = null;
    private usesByKey: Map<string, Found[]> | null = null;
    private aliases = new Map<string, string>();
    private assigned = new Set<string>();
    private stores = new Set<string>();
    private classes = new ClassModel((key) => key);
    private hasDynamicImages = false;

    // The Ren'Py release the game runs on, when known.
    get engineVersion(): EngineVersion | null {
        return this.version;
    }

    set engineVersion(version: EngineVersion | null) {
        this.version = version;
        this.forget();
    }

    // The `config` variables that scripts set.
    get config(): ConfigVariables {
        if (this.variables) return this.variables;
        const scripts = [...this.scripts.values()].sort((a, b) => comparePaths(a.path, b.path));
        const found = scripts.flatMap(({ path, document }) => {
            const isRenPython = path.endsWith("_ren.py");
            let offset = 0;
            return document.chunks.flatMap(({ start, end, statements }) => {
                const chunkOffset = offset;
                for (const statement of statements) {
                    if (statement.kind === "directive" && statement.name.includes("offset") && statement.value) {
                        offset = Number(document.source.slice(start + statement.value.start, start + statement.value.end)) || 0;
                    }
                }
                const cached = this.variablesOf.get(statements);
                const variables = cached ?? findConfigVariables(document.source.slice(start, end), statements, isRenPython);
                if (!cached) this.variablesOf.set(statements, variables);
                return variables.map((variable) => ({
                    ...variable,
                    priority: variable.phase === "early" ? variable.priority : variable.priority + chunkOffset,
                    path,
                    start: start + variable.start,
                }));
            });
        });
        return (this.variables = new ConfigVariables(found));
    }

    // Asset directories scanned by Ren'Py, each ending with a slash.
    mediaDirectories(kind: "image" | "audio"): string[] {
        const known = this.directories.get(kind);
        if (known) return known;
        const [single, several, since] =
            kind === "image" ? ["images_directory", "image_directories", "8.5.0"] : ["audio_directory", "audio_directories", "8.6.0"];
        const initial = kind === "image" ? '"images"' : '"audio"';
        const values = this.version?.isBefore(since)
            ? this.config.whileRunning(single, initial)
            : [...this.config.whileRunning(several, initial), ...this.config.whileRunning(single, "None")];
        const names = values.flatMap((value) => [...value.matchAll(/(["'])(.+?)\1/g)].map((match) => match[2]));
        const directories = [...new Set(names)].map((name) => `${name.replace(/^\/+|\/+$/g, "")}/`);
        this.directories.set(kind, directories);
        return directories;
    }

    // Controls whether `[a[b]]` treats `b` as a literal subscript key.
    private get readsFields(): boolean {
        if (this.interpolatesFields !== null) return this.interpolatesFields;
        const declared = this.buildVersion ?? EngineVersion.parseTuple(this.config.whileRunning("script_version", "None").at(-1)!);
        const initial = declared?.isBefore("8.2.0") ? "False" : "True";
        const isOld = this.version?.isBefore("8.2.0") ?? false;
        return (this.interpolatesFields = isOld || this.config.whileRunning("interpolate_exprs", initial).at(-1) === "False");
    }

    get paths(): string[] {
        return [...this.scripts.keys()];
    }

    // Adds scripts together, so each sees the others' statements.
    load(sources: Iterable<[path: string, source: string]>): void {
        const list = [...sources];
        const { version } = this.registry;
        for (const [path, source] of list) this.registry.update(path, source);
        if (this.registry.version !== version) this.scripts.forEach(({ document }) => document.refresh());
        for (const [path, source] of list) {
            this.scripts.set(path, { path, document: new ScriptDocument(source, this.registry, path.endsWith("_ren.py")) });
        }
        this.forget();
    }

    remove(path: string): void {
        if (!this.scripts.delete(path)) return;
        this.forget();
        if (this.registry.remove(path)) this.scripts.forEach(({ document }) => document.refresh());
    }

    change(path: string, changes: TextChange[]): void {
        const document = this.scripts.get(path)?.document;
        if (!document) return;
        for (const { range, text } of changes) {
            if (range) document.edit(document.offsetAt(range.start), document.offsetAt(range.end), text);
            else document.edit(0, document.source.length, text);
        }
        this.forget();
    }

    /** Finishes work that `change` leaves for a pause in typing. */
    settle(path: string): void {
        const document = this.scripts.get(path)?.document;
        if (!document) return;
        if (!document.isExact) {
            document.reparse();
            this.forget();
        }
        if (!this.registry.update(path, document.source)) return;
        this.scripts.forEach((script) => script.document.refresh());
        this.forget();
    }

    /** Adds a media file by its path inside the game. */
    addFile(name: string, path: string): void {
        this.files.set(name, path);
        this.lowerFiles = null;
        this.images = null;
    }

    removeFile(name: string): void {
        this.files.delete(name);
        this.lowerFiles = null;
        this.images = null;
    }

    /** Looks up a media file by game-relative name using case-insensitive NFC matching like Ren'Py's loader. */
    findFile(name: string): { name: string; path: string } | undefined {
        const exact = this.files.get(name);
        if (exact) return { name, path: exact };
        if (!this.lowerFiles) {
            this.lowerFiles = new Map();
            for (const [fileName, filePath] of this.files) {
                const key = fileName.normalize("NFC").toLowerCase();
                if (!this.lowerFiles.has(key)) this.lowerFiles.set(key, { name: fileName, path: filePath });
            }
        }
        return this.lowerFiles.get(name.normalize("NFC").toLowerCase());
    }

    // Images that Ren'Py defines for files, with their paths.
    get imageNames(): ReadonlyMap<string, string> {
        if (this.images && this.hasCheckedImages) return this.images;
        const directories = this.mediaDirectories("image");
        const key = directories.join("\n");
        this.hasCheckedImages = true;
        if (this.images && this.imageDirectories === key) return this.images;
        this.imageDirectories = key;
        this.images = new Map();
        for (const [name, path] of this.files) {
            if (IMAGE.test(name) && directories.some((directory) => name.startsWith(directory))) this.images.set(assetName(name), path);
        }
        return this.images;
    }

    script(path: string): Script | undefined {
        return this.scripts.get(path);
    }

    get allScripts(): Iterable<Script> {
        return this.scripts.values();
    }

    source(path: string): string | null {
        return this.scripts.get(path)?.document.source ?? null;
    }

    // Every defined key, with its definitions.
    get allDefinitions(): ReadonlyMap<string, Found[]> {
        this.ensureIndex();
        return this.definitions!;
    }

    /** All `store:` keys assigned anywhere in the project. */
    get allAssigned(): ReadonlySet<string> {
        this.ensureIndex();
        return this.assigned;
    }

    /** Resolves the target key for a name after following imports. */
    resolve(path: string, position: Position): { found: Found; key: string }[] {
        return this.at(path, position).map((found) => ({ found, key: this.canonical(found.occurrence.key) }));
    }

    // References to a key, without its definitions.
    referencesTo(key: string): Location[] {
        return unique(
            this.uses(new Set([key]))
                .filter(({ occurrence }) => occurrence.role !== "definition")
                .map(location)
        );
    }

    /** Returns declaration locations for a class path. */
    classDefinitions(path: string): Found[] {
        return this.classes.keysOf(path).flatMap((key) => this.lookup(key));
    }

    /** Returns uses of a name in its own script. */
    highlights(path: string, position: Position): (Range & { isWrite: boolean })[] {
        const script = this.scripts.get(path);
        const found = this.at(path, position);
        const image = found.find(({ occurrence }) => occurrence.key.startsWith("image:"));
        const uses = image ? this.imageUses(image.occurrence.key, script) : this.uses(this.linkedKeys(found));
        const isWrite = ({ occurrence }: Found) => occurrence.role === "definition" || occurrence.role === "write";
        return uniqueFound(uses.filter(({ script: owner }) => owner.path === path)).map((use) => ({ ...location(use), isWrite: isWrite(use) }));
    }

    /** Iterates all symbol occurrences in one script. */
    *occurrencesIn(script: Script): Generator<Found> {
        for (const chunk of script.document.chunks) {
            const index = this.indexOf(script, chunk);
            for (const occurrence of index.occurrences) yield { script, chunk, index, occurrence };
        }
    }

    private forget(): void {
        this.definitions = null;
        this.usesByKey = null;
        this.variables = null;
        this.interpolatesFields = null;
        this.hasCheckedImages = false;
        this.directories.clear();
    }

    definition(path: string, position: Position): Location[] {
        const found = this.at(path, position);
        const image = found.find(({ occurrence }) => occurrence.key.startsWith("image:"));
        if (image) return this.imageDefinitions(image.occurrence.key);
        const keys = found.map(({ occurrence }) => this.canonical(occurrence.key));
        // For an unknown object, any method of that name counts.
        const exact = keys.filter((key) => !key.startsWith("method:") && this.lookup(key).length > 0);
        return this.definitionsOf(new Set(exact.length > 0 ? exact : keys)).map(location);
    }

    references(path: string, position: Position, includeDefinitions: boolean): Location[] {
        const found = this.at(path, position);
        const image = found.find(({ occurrence }) => occurrence.key.startsWith("image:"));
        const uses = image ? this.imageUses(image.occurrence.key) : this.uses(this.linkedKeys(found));
        const definitions = new Set(
            includeDefinitions || image ? [] : this.definitionsOf(this.linkedKeys(found)).map(({ occurrence }) => occurrence)
        );
        const kept = uses.filter(({ occurrence }) => !definitions.has(occurrence) && (includeDefinitions || occurrence.role !== "definition"));
        return unique(kept.map(location));
    }

    // The name at a position, if it can be renamed.
    renameTarget(path: string, position: Position): Range & { name: string } {
        const found = this.at(path, position);
        if (found.length === 0) throw new RenameError("There is no name to rename here.");
        const [first] = found;
        const name = textOf(first);
        this.checkRename(found, name);
        const { start, end } = location(first);
        return { start, end, name };
    }

    rename(path: string, position: Position, newName: string): RenameResult {
        const found = this.at(path, position);
        const { name } = this.renameTarget(path, position);
        if (!IDENTIFIER.test(newName) || PYTHON_KEYWORDS.has(newName)) throw new RenameError(`'${newName}' is not a valid name.`);
        if (newName === name) return { edits: [], changedDialogue: 0 };

        const keys = this.linkedKeys(found);
        const ownKeys = this.isAlias(found, name) ? found.map(({ occurrence }) => occurrence.key) : keys;
        for (const key of ownKeys) {
            if (key.startsWith("local:") || key.startsWith("argument:")) continue;
            const renamed = key.slice(0, key.length - name.length) + newName;
            const [existing] = this.definitionsOf(new Set([renamed]));
            if (existing) {
                const { start } = location(existing);
                throw new RenameError(`'${newName}' is already defined in ${basename(existing.script.path)}, line ${start.line + 1}.`);
            }
        }

        const uses = this.uses(keys).filter((use) => textOf(use) === name);
        uses.forEach((use) => this.checkCapture(use, newName));
        const edits = unique(uses.map(location)).map((place) => ({ ...place, text: newName }));
        const label = [...keys].find((key) => key.startsWith("label:"));
        if (label) edits.push(...this.translationEdits(label.slice(6), name, newName));
        return { edits, changedDialogue: this.changedDialogue(uses) };
    }

    problems(path: string): Problem[] {
        const script = this.scripts.get(path);
        if (!script) return [];
        const allowsEmptyAtl = this.version?.isBefore("8.2.0") ?? false;
        const issues = script.document.issues().filter(({ code }) => code !== "empty-atl" || !allowsEmptyAtl);
        const problems = issues.map((issue): Problem => {
            const isTab = script.document.source[issue.start] === "\t" && issue.code === "lexical";
            return { ...rangeOf(script, 0, issue), message: issue.message, severity: "error", code: isTab ? "tab" : issue.code };
        });
        // Modules load on request, into a game this cannot know.
        if (isModule(script)) return problems;
        for (const chunk of script.document.chunks) {
            const index = this.indexOf(script, chunk);
            for (const occurrence of index.occurrences) {
                const problem = this.nameProblem({ script, chunk, index, occurrence });
                if (problem) problems.push({ ...rangeOf(script, chunk.start, occurrence), ...problem });
            }
        }
        return problems;
    }

    private nameProblem(found: Found): Omit<Problem, keyof Range> | null {
        const { key, role } = found.occurrence;
        const name = key.slice(key.indexOf(":") + 1);

        if (role === "definition" && key.startsWith("label:")) {
            const isConditional = (entry: Found) => entry.index.conditionalLabels.has(key);
            if (isConditional(found)) return null;
            const other = this.lookup(key).find((entry) => entry.occurrence !== found.occurrence && !isConditional(entry) && !isModule(entry.script));
            if (!other || this.allowsDuplicate(found, other)) return null;
            const place = `${basename(other.script.path)}, line ${location(other).start.line + 1}`;
            return { message: `Label '${name}' is also defined in ${place}.`, severity: "error", code: "duplicate-label" };
        }

        if (role !== "reference" || this.hasHiddenScripts) return null;
        if (key.startsWith("label:")) {
            if (this.lookup(key).length > 0 || engineNames.labels.has(name)) return null;
            return { message: `Label '${name}' is not defined.`, severity: "warning", code: "undefined-label" };
        }
        if (key.startsWith("screen:")) {
            if (this.lookup(key).length > 0 || engineNames.screens.has(name)) return null;
            return { message: `Screen '${name}' is not defined.`, severity: "warning", code: "undefined-screen" };
        }
        if (key.startsWith("image:")) {
            if (this.imageExists(name)) return null;
            return { message: `Image '${name}' is not defined.`, severity: "warning", code: "undefined-image" };
        }
        return null;
    }

    private allowsDuplicate(one: Found, other: Found): boolean {
        const place = ({ script, chunk, occurrence }: Found) => ({ path: script.path, offset: chunk.start + occurrence.start });
        const [a, b] = [place(one), place(other)];
        const isLater = a.path === b.path ? a.offset > b.offset : a.path > b.path;
        const { path, offset } = isLater ? a : b;
        return (
            this.config.whileReading("allow_duplicate_labels", path, offset) === "True" ||
            this.config.whileRunning("ignore_duplicate_labels", "False").at(-1) === "True"
        );
    }

    indexOf(script: Script, chunk: Chunk): ChunkIndex {
        if (this.indexesFields !== this.readsFields) {
            this.indexesFields = this.readsFields;
            this.indexes = new WeakMap();
        }
        let index = this.indexes.get(chunk.statements);
        if (!index) {
            index = indexChunk(script.document.source.slice(chunk.start, chunk.end), chunk.statements, this.indexesFields, script.document.isPython);
            this.indexes.set(chunk.statements, index);
        }
        return index;
    }

    private *occurrences(): Generator<Found> {
        for (const script of this.scripts.values()) yield* this.occurrencesIn(script);
    }

    /** Returns all definitions of a symbol key. */
    lookup(key: string): Found[] {
        this.ensureIndex();
        return this.definitions!.get(key) ?? [];
    }

    private ensureIndex(): void {
        if (this.definitions) return;
        this.aliases = new Map();
        this.assigned = new Set();
        this.stores = new Set();
        this.classes = new ClassModel((name) => this.followImports(name));
        this.hasDynamicImages = false;
        const definitions = new Map<string, Found[]>();
        for (const script of this.scripts.values()) {
            for (const chunk of script.document.chunks) {
                const index = this.indexOf(script, chunk);
                index.aliases.forEach(([from, to]) => from !== to && this.aliases.set(from, to));
                index.assigned.forEach((name) => this.assigned.add(name));
                this.classes.add(index);
                this.hasDynamicImages ||= index.hasDynamicImages;
                for (const occurrence of index.occurrences) {
                    if (occurrence.role !== "definition") continue;
                    const list = definitions.get(occurrence.key);
                    const found = { script, chunk, index, occurrence };
                    if (list) list.push(found);
                    else definitions.set(occurrence.key, [found]);
                }
            }
        }
        for (const name of definitions.keys()) if (name.startsWith("store:") && name.includes(".")) this.stores.add(name.split(".", 1)[0]);
        // Canonicalize aliased assigned names so `from store import foo as bar; bar = 1` marks `store:foo` assigned.
        for (const name of [...this.assigned]) {
            const target = this.followImports(name);
            if (target !== name) this.assigned.add(target);
        }
        this.definitions = definitions;
    }

    /** True if any script assigns to a store or variable. */
    isAssigned(name: string): boolean {
        const key = this.canonical(name);
        return this.lookup(key).length > 0 || this.assigned.has(key) || this.assigned.has(name) || this.stores.has(key);
    }

    // Definitions, or the assignments of a name that has none.
    private definitionsOf(keys: Set<string>): Found[] {
        const found = [...keys].flatMap((key) => this.lookup(key));
        if (found.length > 0 || keys.size === 0) return uniqueFound(found);
        return uniqueFound(this.uses(keys).filter(({ occurrence }) => occurrence.role === "write"));
    }

    private uses(keys: Set<string>): Found[] {
        if (!this.usesByKey) {
            this.usesByKey = new Map();
            for (const found of this.occurrences()) {
                const key = this.canonical(found.occurrence.key);
                const list = this.usesByKey.get(key);
                if (list) list.push(found);
                else this.usesByKey.set(key, [found]);
            }
        }
        return [...keys].flatMap((key) => this.usesByKey!.get(key) ?? []);
    }

    // The key something is defined under, past imports and objects.
    canonical(key: string): string {
        this.ensureIndex();
        return this.classes.resolve(key);
    }

    /** Returns classes associated with a name or its assigned value. */
    classesOf(key: string): ClassValue[] {
        this.ensureIndex();
        return this.classes.valuesOf(key);
    }

    // Keys of a class's members by name, inherited ones included.
    membersOf(path: string): Map<string, string> {
        this.ensureIndex();
        return this.classes.members(path);
    }

    /** Returns the members that `super()` reaches in a class. */
    inheritedMembersOf(path: string): Map<string, string> {
        this.ensureIndex();
        return this.classes.members(path, this.classes.bases(path));
    }

    // Resolves store-level imports transitively while guarding against cycles.
    private followImports(key: string): string {
        if (this.aliases.size === 0) return key;
        let name = key;
        const seen = new Set<string>([name]);
        for (;;) {
            const parts = name.split(".");
            let next = name;
            for (let size = parts.length; size > 0 && next === name; size--) {
                const target = this.aliases.get(parts.slice(0, size).join("."));
                if (target) next = [target, ...parts.slice(size)].join(".");
            }
            if (next === name || seen.has(next)) break;
            seen.add(next);
            name = next;
        }
        return name;
    }

    // Occurrences that share the narrowest span at a position.
    private at(path: string, position: Position): Found[] {
        const script = this.scripts.get(path);
        if (!script) return [];
        const { document } = script;
        const offset = document.offsetAt(position);
        const at = document.chunkIndexAt(offset);
        const covering = document.chunks.slice(Math.max(0, at - 1), at + 1).flatMap((chunk) => {
            const index = this.indexOf(script, chunk);
            return index.occurrences
                .filter(({ start, end }) => chunk.start + start <= offset && offset <= chunk.start + end)
                .map((occurrence) => ({ script, chunk, index, occurrence }));
        });
        const width = ({ occurrence }: Found) => occurrence.end - occurrence.start;
        // Between two touching names, the one that starts here wins.
        covering.sort((a, b) => width(a) - width(b) || b.chunk.start + b.occurrence.start - a.chunk.start - a.occurrence.start);
        const [first] = covering;
        return covering.filter((entry) => entry.chunk === first.chunk && sameSpan(entry.occurrence, first.occurrence));
    }

    // Keys naming the same thing, such as parameter and keyword.
    private linkedKeys(found: Found[]): Set<string> {
        const keys = new Set(found.map(({ occurrence }) => this.canonical(occurrence.key)).filter((key) => !key.startsWith("method:")));
        for (;;) {
            const { size } = keys;
            const definitions = [...this.uses(keys)].filter(({ occurrence }) => occurrence.role === "definition");
            for (const { index, occurrence } of definitions) {
                if (occurrence.kind !== "parameter") continue;
                for (const other of index.occurrences) {
                    if (sameSpan(other, occurrence) && !other.key.startsWith("method:")) keys.add(this.canonical(other.key));
                }
            }
            if (keys.size === size) return keys;
        }
    }

    private checkRename(found: Found[], name: string): void {
        const keys = found.map(({ occurrence }) => this.canonical(occurrence.key));
        const has = (prefix: string) => keys.some((key) => key.startsWith(prefix));
        if (has("image:")) throw new RenameError("Images cannot be renamed, because attributes are shared between them.");
        if (has("style:")) throw new RenameError("Styles cannot be renamed, because style prefixes refer to them.");
        if (keys.some((key) => this.isAttribute(key))) {
            throw new RenameError("Attributes cannot be renamed, because the class of an object is not always known.");
        }

        const isEngineName = keys.some(
            (key) =>
                MANAGED_STORES.test(key) ||
                (key.startsWith("label:") && (SPECIAL_LABELS.has(name) || engineNames.labels.has(key.slice(6)))) ||
                (key.startsWith("screen:") && (SPECIAL_SCREENS.has(name) || engineNames.screens.has(name))) ||
                (key.startsWith("store:") && engineNames.variables.has(key.slice(6)))
        );
        if (isEngineName && !this.isAlias(found, name)) throw new RenameError(`'${name}' is a name that Ren'Py itself uses.`);

        const definitions = this.definitionsOf(this.linkedKeys(found));
        if (definitions.length === 0) throw new RenameError(`No definition of '${name}' was found in this project.`);

        const methods = new Set(
            definitions.flatMap(({ index, occurrence }) =>
                index.occurrences.filter((other) => sameSpan(other, occurrence) && other.key.startsWith("method:")).map((other) => other.key)
            )
        );
        if (methods.size > 0 && this.uses(methods).some(({ occurrence }) => occurrence.role === "reference")) {
            throw new RenameError(`'${name}' is passed by name to a method that several classes may define.`);
        }
    }

    // True if an import aliases a symbol under a local name.
    private isAlias(found: Found[], name: string): boolean {
        return found.some(({ occurrence }) => {
            const key = this.canonical(occurrence.key);
            return key.startsWith("store:") && !key.endsWith(`:${name}`) && !key.endsWith(`.${name}`);
        });
    }

    // True if the name accesses a class or instance member.
    private isAttribute(key: string): boolean {
        if (/^(?:member|super|result):|^local:.*\./.test(key)) return true;
        if (!key.startsWith("store:")) return false;
        const parts = key.split(".");
        const owners = parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("."));
        return this.uses(new Set(owners)).some(({ occurrence: { role, kind } }) => role === "definition" || (role === "write" && kind !== null));
    }

    // Refuses a name that already means something at a use.
    private checkCapture({ script, chunk, index, occurrence }: Found, newName: string): void {
        if (!/^(?:store|local):/.test(occurrence.key)) return;
        const isLocal = occurrence.key.startsWith("local:");
        const enclosing = index.scopes.filter((scope) => occurrence.start >= scope.start && occurrence.end <= scope.end);
        const owner = isLocal ? enclosing.find((scope) => [...scope.names.values()].includes(occurrence.key)) : undefined;
        for (const scope of enclosing) {
            if (isLocal && owner && (scope.start < owner.start || scope.end > owner.end)) continue;
            const bound = scope.names.get(newName);
            let isTaken = bound !== undefined && bound !== occurrence.key;
            if (!isTaken && isLocal && scope === owner) {
                const storeKey = scope.store ? `store:${scope.store}.${newName}` : `store:${newName}`;
                const outerKeys = new Set(
                    enclosing
                        .filter((outer) => outer !== owner && outer.start <= owner.start && outer.end >= owner.end)
                        .map((outer) => outer.names.get(newName))
                        .filter((key): key is string => Boolean(key && key !== occurrence.key))
                );
                isTaken = index.occurrences.some(
                    ({ key, start, end }) =>
                        start >= scope.start && end <= scope.end && (key === `store:${newName}` || key === storeKey || outerKeys.has(key))
                );
            }
            if (!isTaken) continue;
            const { line } = script.document.positionAt(chunk.start + occurrence.start);
            throw new RenameError(`'${newName}' already means something else in ${basename(script.path)}, line ${line + 1}.`);
        }
    }

    // Identifiers of translated dialogue embed the enclosing label name.
    private translationEdits(label: string, name: string, newName: string): Edit[] {
        this.ensureIndex();
        const labels = [...this.definitions!.keys()].filter((key) => key.startsWith("label:")).map((key) => key.slice(6));
        const isRenamed = (other: string) => other === label || other.startsWith(`${label}.`);
        const kept = new Set(labels.filter((other) => !isRenamed(other)).map(identifierPrefix));
        const renamed = new Map(
            labels
                .filter(isRenamed)
                .map((other) => [other, label.slice(0, label.length - name.length) + newName + other.slice(label.length)])
                .map(([from, to]) => [identifierPrefix(from), identifierPrefix(to)])
        );

        const edits: Edit[] = [];
        for (const script of this.scripts.values()) {
            for (const chunk of script.document.chunks) {
                for (const translation of this.indexOf(script, chunk).translations) {
                    const text = renamed.get(translation.text);
                    if (text && !kept.has(translation.text)) edits.push({ path: script.path, ...rangeOf(script, chunk.start, translation), text });
                }
            }
        }
        return edits;
    }

    private changedDialogue(uses: Found[]): number {
        const hasTranslations = [...this.scripts.values()].some((script) =>
            script.document.chunks.some((chunk) => this.indexOf(script, chunk).translations.length > 0)
        );
        if (!hasTranslations) return 0;
        const changed = new Set<Span>();
        for (const { index, occurrence } of uses) {
            const line = index.dialogue.find(({ start, end }) => start <= occurrence.start && occurrence.end <= end);
            if (line) changed.add(line);
        }
        return changed.size;
    }

    private imageExists(name: string): boolean {
        this.ensureIndex();
        if (this.hasDynamicImages || this.hasArchives || engineNames.images.has(name)) return true;
        const [tag] = name.split(" ");
        return engineNames.images.has(tag) || this.matchingImages(name).length > 0 || this.imageFiles(name).length > 0;
    }

    private imageDefinitions(key: string): Location[] {
        const name = key.slice(6);
        const defined = this.matchingImages(name).map(location);
        if (defined.length > 0) return defined;
        const start = { line: 0, character: 0 };
        return this.imageFiles(name).map((path) => ({ path, start, end: start }));
    }

    // Images with every attribute named, and the fewest others.
    private matchingImages(name: string): Found[] {
        const exact = this.lookup(`image:${name}`);
        if (exact.length > 0) return exact;
        const candidates = [...this.definitions!].filter(([key]) => key.startsWith("image:") && matchesImage(name, key.slice(6)));
        const layered = this.lookup(`image:${name.split(" ")[0]}`).filter((found) => isLayered(found));
        const size = Math.min(...candidates.map(([key]) => key.split(" ").length));
        const closest = candidates.filter(([key]) => key.split(" ").length === size).flatMap(([, found]) => found);
        return closest.length > 0 ? closest : layered;
    }

    private imageFiles(name: string): string[] {
        const exact = this.imageNames.get(name);
        if (exact) return [exact];
        const matching = [...this.imageNames].filter(([image]) => matchesImage(name, image));
        const size = Math.min(...matching.map(([image]) => image.split(" ").length));
        return matching.filter(([image]) => image.split(" ").length === size).map(([, path]) => path);
    }

    private imageUses(key: string, script?: Script): Found[] {
        const targets = new Set(this.matchingImages(key.slice(6)).map(({ occurrence }) => occurrence.key));
        const cache = new Map<string, boolean>();
        const isUse = (other: string) => {
            let result = cache.get(other);
            if (result === undefined) {
                result =
                    other === key || targets.has(other) || this.matchingImages(other.slice(6)).some((found) => targets.has(found.occurrence.key));
                cache.set(other, result);
            }
            return result;
        };
        const source = script ? this.occurrencesIn(script) : this.occurrences();
        return [...source].filter(({ occurrence }) => occurrence.key.startsWith("image:") && isUse(occurrence.key));
    }
}

export function location({ script, chunk, occurrence }: Found): Location {
    return { path: script.path, ...rangeOf(script, chunk.start, occurrence) };
}

function isModule({ path }: Script): boolean {
    return path.endsWith(".rpym");
}

export function rangeOf({ document }: Script, offset: number, { start, end }: Span): Range {
    return { start: document.positionAt(offset + start), end: document.positionAt(offset + end) };
}

export function textOf({ script, chunk, occurrence }: Found): string {
    return script.document.source.slice(chunk.start + occurrence.start, chunk.start + occurrence.end);
}

function sameSpan(a: Span, b: Span): boolean {
    return a.start === b.start && a.end === b.end;
}

function isLayered({ script, chunk, occurrence }: Found): boolean {
    const { source } = script.document;
    const start = chunk.start + occurrence.start;
    return /\blayeredimage\s+$/.test(source.slice(Math.max(0, start - 40), start));
}

// True if the image matches the requested tag and attributes.
function matchesImage(name: string, image: string): boolean {
    const [tag, ...attributes] = name.split(" ");
    const [imageTag, ...imageAttributes] = image.split(" ");
    return tag === imageTag && attributes.every((attribute) => attribute.startsWith("-") || imageAttributes.includes(attribute));
}

function identifierPrefix(label: string): string {
    return label.replaceAll(".", "_");
}

/** Derives Ren'Py's automatic image/audio name for a media path. */
export function assetName(file: string): string {
    return basename(file)
        .replace(/\.[^.]*$/, "")
        .toLowerCase()
        .split("@")[0];
}

/** Compares file paths using POSIX separators so sort order matches Ren'Py on Windows. */
export function comparePaths(a: string, b: string): number {
    const left = a.replaceAll("\\", "/");
    const right = b.replaceAll("\\", "/");
    return left < right ? -1 : left > right ? 1 : 0;
}

export function basename(path: string): string {
    return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

function uniqueFound(found: Found[]): Found[] {
    const seen = new Set<string>();
    return found.filter(({ script, chunk, occurrence }) => {
        const id = `${script.path}:${chunk.start + occurrence.start}`;
        return !seen.has(id) && seen.add(id);
    });
}

function unique(locations: Location[]): Location[] {
    const seen = new Set<string>();
    return locations.filter(({ path, start }) => {
        const id = `${path}:${start.line}:${start.character}`;
        return !seen.has(id) && seen.add(id);
    });
}
