import { Project, Script } from "src/analysis/project";
import { Position } from "src/parser/document";

export type Files = Record<string, string>;

export interface Opened {
    project: Project;
    path: string;
    script: Script;
    position: Position;
}

/** Loads scripts, where `^` marks the position to ask about. */
export function open(files: Files | string, mediaFiles: string[] = []): Opened {
    const scripts = typeof files === "string" ? { "a.rpy": files } : files;
    const [path, marked] = Object.entries(scripts).find(([, source]) => source.includes("^")) ?? Object.entries(scripts)[0];
    const before = marked.slice(0, Math.max(0, marked.indexOf("^"))).split("\n");
    const project = new Project();
    project.load(Object.entries(scripts).map(([name, source]) => [name, source.replace("^", "")]));
    for (const name of mediaFiles) project.addFile(name, `/game/${name}`);
    const position = { line: before.length - 1, character: before[before.length - 1].length };
    return { project, path, script: project.script(path)!, position };
}

/** Loads a script together with project media files rooted under `/game/`. */
export function openWithFiles(source: string, files: string[] = [], file = "script.rpy"): Project {
    const project = new Project();
    project.load([[file, source]]);
    for (const name of files) project.addFile(name, `/game/${name}`);
    return project;
}
