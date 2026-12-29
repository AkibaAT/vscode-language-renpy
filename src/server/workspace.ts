import { Dirent, readdirSync } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import * as path from "node:path";

import { Project } from "src/analysis/project";
import { MEDIA_EXT_REGEX } from "src/utilities/media-extensions";

import { EngineSettings, findBuildVersion, findEngineVersion } from "./engine";

const SCRIPT = /(?:\.rpym?|_ren\.py)$/;
const COMPILED = /\.rpym?c$/;
const ARCHIVE = /\.rpa$/i;
const SCRIPT_ARCHIVE = /script[^/\\]*\.rpa$/i;
const ENGINE = path.join("renpy", "common");
const SKIPPED_DIRECTORIES = new Set(["node_modules", "__pycache__", "cache", "saves", "old-game"]);
const MAX_CONCURRENT_IO = 32;

function isEngineRoot(directory: string): boolean {
    return directory === ENGINE || directory.endsWith(path.sep + ENGINE);
}

function hasOtherScripts(root: string, openedFiles?: string | Iterable<string>): boolean {
    const queue = [root];
    const opened = new Set<string>(
        openedFiles === undefined ? [] : typeof openedFiles === "string" ? [path.resolve(openedFiles)] : [...openedFiles].map((f) => path.resolve(f))
    );
    while (queue.length > 0) {
        const current = queue.pop()!;
        let entries: Dirent[];
        try {
            entries = readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.name.startsWith(".") && !entry.name.startsWith("..")) continue;
            if (entry.isDirectory()) {
                if (!SKIPPED_DIRECTORIES.has(entry.name)) queue.push(path.join(current, entry.name));
                continue;
            }
            if (!entry.isFile()) continue;
            const full = path.resolve(current, entry.name);
            if (opened.has(full)) continue;
            if (SCRIPT.test(entry.name) || COMPILED.test(entry.name) || SCRIPT_ARCHIVE.test(entry.name)) return true;
        }
    }
    return false;
}

interface Scan {
    scripts: string[];
    media: string[];
    compiled: string[];
}

export function isScript(file: string): boolean {
    return SCRIPT.test(file);
}

/** The projects in the open folders. */
export class Workspace {
    private readonly projects = new Map<string, Project>();
    private readonly open = new Set<string>();
    private readonly folders = new Set<string>();
    private engine: EngineSettings = { targetVersion: "", executable: "" };

    /** Every project a script belongs to, by its root directory. */
    get all(): Iterable<Project> {
        return this.projects.values();
    }

    get openPaths(): Iterable<string> {
        return this.open;
    }

    /** Updates engine settings and re-detects each project's Ren'Py version. */
    configure(engine: EngineSettings): void {
        this.engine = engine;
        for (const [root, project] of this.projects) this.findEngine(root, project);
    }

    projectOf(file: string): Project | undefined {
        return this.projects.get(this.rootOf(file));
    }

    async addFolder(folder: string): Promise<void> {
        this.folders.add(folder);
        const { scripts, media, compiled } = await scan(folder);
        const sources = await mapConcurrent(
            scripts.filter((file) => !this.open.has(file)),
            MAX_CONCURRENT_IO,
            async (file): Promise<[string, string | null]> => [file, await read(file)]
        );

        const grouped = new Map<string, [string, string][]>();
        for (const [file, source] of sources) {
            if (source === null || this.open.has(file)) continue;
            const root = this.rootOf(file);
            const group = grouped.get(root);
            if (group) group.push([file, source]);
            else grouped.set(root, [[file, source]]);
        }
        for (const [root, group] of grouped) this.projectAt(root).load(group);

        media.forEach((file) => this.setMedia(file, true, true));
        const known = new Set(scripts);
        for (const file of compiled) {
            const root = this.rootOf(file);
            const hasArchive = ARCHIVE.test(file);
            const hasSource = COMPILED.test(file) && [file.slice(0, -1), file.replace(COMPILED, "_ren.py")].some((source) => known.has(source));
            const isHidden = COMPILED.test(file) ? !hasSource : SCRIPT_ARCHIVE.test(file);
            if (!hasArchive && !isHidden) continue;
            const project = path.basename(root) === "game" ? this.projectAt(root) : this.projects.get(root);
            if (project && hasArchive) project.hasArchives = true;
            if (project && isHidden) project.hasHiddenScripts = true;
        }
    }

    removeFolder(folder: string): void {
        this.folders.delete(folder);
        const relocated: [string, string][] = [];
        for (const [root, project] of this.projects) {
            for (const file of project.paths) {
                if (!isInside(file, folder)) continue;
                if (!this.open.has(file)) {
                    project.remove(file);
                } else if (this.rootOf(file) !== root) {
                    const text = project.source(file);
                    project.remove(file);
                    if (text !== null) relocated.push([file, text]);
                }
            }
            for (const [name, file] of [...project.files]) if (isInside(file, folder)) project.removeFile(name);
            if (isInside(root, folder)) {
                project.hasArchives = false;
                project.hasHiddenScripts = project.paths.length > 0 && hasOtherScripts(root, project.paths);
            }
            if (project.paths.length === 0 && !this.hasTrackedMedia(project)) {
                this.projects.delete(root);
            }
        }
        for (const [file, text] of relocated) {
            this.projectAt(this.rootOf(file)).load([[file, text]]);
        }
    }

    openScript(file: string, text: string): void {
        this.open.add(file);
        const project = this.projectAt(this.rootOf(file), file);
        if (project.source(file) !== text) project.load([[file, text]]);
    }

    async closeScript(file: string): Promise<void> {
        this.open.delete(file);
        const root = this.rootOf(file);
        if (!this.isInsideWorkspace(file)) {
            const project = this.projects.get(root);
            if (project) {
                project.remove(file);
                if (project.paths.length === 0) {
                    this.projects.delete(root);
                }
            }
            return;
        }
        await this.reload(file);
    }

    /** Applies a change on disk, unless an editor is open. */
    async reload(file: string): Promise<void> {
        if (MEDIA_EXT_REGEX.test(file)) {
            this.setMedia(file, await exists(file), false);
            return;
        }
        if (!isScript(file)) {
            if (!(await exists(file))) this.removeDirectory(file);
            return;
        }
        if (this.open.has(file)) return;
        const source = await read(file);
        if (this.open.has(file)) return;
        const root = this.rootOf(file);
        const project = source === null ? this.projects.get(root) : this.projectAt(root);
        if (!project) return;
        if (source === null) {
            project.remove(file);
            if (project.paths.length === 0 && !this.hasTrackedMedia(project)) {
                this.projects.delete(root);
            }
        } else if (project.source(file) !== source) {
            project.load([[file, source]]);
        }
    }

    private removeDirectory(directory: string): void {
        for (const [root, project] of [...this.projects]) {
            for (const script of project.paths) {
                if (isInside(script, directory) && !this.open.has(script)) project.remove(script);
            }
            for (const [name, media] of [...project.files]) {
                if (isInside(media, directory)) project.removeFile(name);
            }
            if (project.paths.length === 0 && !this.hasTrackedMedia(project)) {
                this.projects.delete(root);
            }
        }
    }

    private projectAt(root: string, openedFile?: string): Project {
        let project = this.projects.get(root);
        if (!project) {
            project = new Project();
            project.isEngine = isEngineRoot(root);
            // A standalone script outside workspace folders may have sibling scripts on disk we did not scan.
            project.hasHiddenScripts = !this.isInsideWorkspace(root) && (path.basename(root) !== "game" || hasOtherScripts(root, openedFile));
            this.findEngine(root, project);
            project.buildVersion = findBuildVersion(root);
            this.projects.set(root, project);
        }
        return project;
    }

    private findEngine(root: string, project: Project): void {
        project.engineVersion = findEngineVersion(root, this.engine);
    }

    // Finds the outermost `game` or engine directory within the workspace folder, falling back to the folder itself.
    private rootOf(file: string): string {
        let folder: string | undefined;
        for (const entry of this.folders) {
            if (isInside(file, entry) && (!folder || entry.length > folder.length)) folder = entry;
        }
        if (folder) {
            let best: string | null = null;
            let directory = path.dirname(file);
            for (;;) {
                if (path.basename(directory) === "game" || isEngineRoot(directory)) best = directory;
                if (directory === folder) break;
                const parent = path.dirname(directory);
                if (parent === directory || !isInside(parent, folder)) break;
                directory = parent;
            }
            return best ?? folder;
        }
        let directory = path.dirname(file);
        while (path.basename(directory) !== "game" && !isEngineRoot(directory)) {
            const parent = path.dirname(directory);
            if (parent === directory) return path.dirname(file);
            directory = parent;
        }
        return directory;
    }

    private isInsideWorkspace(file: string): boolean {
        return [...this.folders].some((folder) => isInside(file, folder));
    }

    private hasTrackedMedia(project: Project): boolean {
        return project.files.size > 0 || project.hasArchives || project.hasHiddenScripts;
    }

    private setMedia(file: string, isPresent: boolean, createGameProject: boolean): void {
        const root = this.rootOf(file);
        const name = path.relative(root, file).split(path.sep).join("/");
        if (isPresent) {
            const project = createGameProject && path.basename(root) === "game" ? this.projectAt(root) : this.projects.get(root);
            project?.addFile(name, file);
        } else {
            const project = this.projects.get(root);
            if (project) {
                project.removeFile(name);
                if (project.paths.length === 0 && !this.hasTrackedMedia(project)) {
                    this.projects.delete(root);
                }
            }
        }
    }
}

function isInside(file: string, folder: string): boolean {
    const relative = path.relative(folder, file);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function read(file: string): Promise<string | null> {
    return readFile(file, "utf8").catch(() => null);
}

function exists(file: string): Promise<boolean> {
    return access(file).then(
        () => true,
        () => false
    );
}

async function mapConcurrent<Item, Result>(items: readonly Item[], limit: number, fn: (item: Item) => Promise<Result>): Promise<Result[]> {
    const results: Result[] = new Array<Result>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

async function scan(folder: string): Promise<Scan> {
    const found: Scan = { scripts: [], media: [], compiled: [] };
    const visited = new Set<string>();

    const visit = async (directory: string): Promise<void> => {
        const real = await realpath(directory).catch(() => null);
        if (!real || visited.has(real)) return;
        visited.add(real);
        const entries = await readdir(directory, { withFileTypes: true }).catch((): Dirent[] => []);
        const subdirs: string[] = [];
        for (const entry of entries) {
            const file = path.join(directory, entry.name);
            const kind = entry.isSymbolicLink() ? await stat(file).catch(() => null) : entry;
            if (kind?.isDirectory()) {
                if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) subdirs.push(file);
            } else if (isScript(file)) {
                found.scripts.push(file);
            } else if (MEDIA_EXT_REGEX.test(file)) {
                found.media.push(file);
            } else if (COMPILED.test(file) || ARCHIVE.test(file)) {
                found.compiled.push(file);
            }
        }
        await mapConcurrent(subdirs, MAX_CONCURRENT_IO, visit);
    };

    await visit(folder);
    found.scripts.sort((a, b) => a.localeCompare(b));
    return found;
}
