import { readdirSync, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";

import { EngineVersion } from "src/parser/engine-version";

export interface EngineSettings {
    /** User-configured target Ren'Py version (for example `8.2.3`). */
    targetVersion: string;
    /** Path of the Ren'Py launcher script. */
    executable: string;
}

/** Detects the target Ren'Py version for a game directory, or null if unknown. */
export function findEngineVersion(root: string, { targetVersion, executable }: EngineSettings): EngineVersion | null {
    const chosen = EngineVersion.parse(targetVersion);
    if (chosen) return chosen;
    for (const directory of enginePlaces(root, executable)) {
        const version = readVersion(directory);
        if (version) return version;
    }
    return null;
}

function enginePlaces(root: string, executable: string): string[] {
    const parent = path.dirname(root);
    const dirs = [parent, root, path.dirname(parent)];
    if (executable) {
        let resolved = executable;
        try {
            resolved = realpathSync(executable);
        } catch {
            // Fall back to the provided path when it cannot be canonicalized.
        }
        const dir = path.dirname(resolved);
        dirs.push(dir);
        if (/[\\/][^\\/]+\.app[\\/]Contents[\\/]MacOS$/i.test(dir)) {
            dirs.push(path.resolve(dir, "../../.."));
        }
    }
    return dirs;
}

/** Reads the Ren'Py version recorded for a built game, if present. */
export function findBuildVersion(root: string): EngineVersion | null {
    return EngineVersion.parseTuple(read(path.join(root, "script_version.txt")));
}

// Reads the version of the engine in a directory.
function readVersion(directory: string): EngineVersion | null {
    const engine = path.join(directory, "renpy");
    const stated = /^version\s*=\s*u?["']([\d.]+)/m.exec(read(path.join(engine, "vc_version.py")));
    if (stated) return EngineVersion.parse(stated[1]);

    // Ren'Py 7.5 and 8.0 share this file.
    const tuples = [...read(path.join(engine, "__init__.py")).matchAll(/^\s*version_tuple\s*=\s*(?:VersionTuple)?\((\d+),\s*(\d+),\s*(\d+)/gm)];
    const versions = tuples.flatMap(([, ...parts]) => EngineVersion.parse(parts.join(".")) ?? []);
    if (versions.length === 1) return versions[0];
    if (versions.length >= 2) {
        const isPython3 = list(path.join(directory, "lib")).some((name) => name.startsWith("py3-"));
        return versions.find(({ major }) => major === (isPython3 ? 8 : 7)) ?? versions[0];
    }

    // Ren'Py 8.5+ git checkouts without a generated vc_version.py define versions in versions.py.
    const versionsSource = read(path.join(engine, "versions.py"));
    const byBranch = new Map<string, EngineVersion>();
    for (const match of versionsSource.matchAll(/Version\(\s*["']([^"']+)["']\s*,\s*\((\d+),\s*(\d+),\s*(\d+)\)/g)) {
        const parsed = EngineVersion.parse(`${match[2]}.${match[3]}.${match[4]}`);
        if (parsed) byBranch.set(match[1], parsed);
    }
    if (byBranch.size === 0) return null;

    const head = readGitHead(directory);
    const branch = /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1] ?? "";
    const fix = byBranch.get("fix");
    if (branch && byBranch.has(branch)) return byBranch.get(branch)!;
    if (fix && branch === `okapy/${fix.toString()}`) return fix;
    return byBranch.get("main") ?? byBranch.values().next().value ?? null;
}

function readGitHead(directory: string): string {
    const dotGit = path.join(directory, ".git");
    const direct = read(path.join(dotGit, "HEAD")).trim();
    if (direct) return direct;
    const pointer = /^gitdir:\s*(.+)$/m.exec(read(dotGit))?.[1]?.trim();
    if (!pointer) return "";
    return read(path.join(path.resolve(directory, pointer), "HEAD")).trim();
}

function read(file: string): string {
    try {
        return readFileSync(file, "utf8");
    } catch {
        return "";
    }
}

function list(directory: string): string[] {
    try {
        return readdirSync(directory);
    } catch {
        return [];
    }
}
