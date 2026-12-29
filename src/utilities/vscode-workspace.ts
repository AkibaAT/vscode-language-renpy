import * as path from "node:path";

import { workspace } from "vscode";

/** Computes a path relative to the workspace folder. */
export function stripWorkspaceFromFile(str: string): string {
    const wf = getWorkspaceFolder().replace(/[\\/]+$/, "");
    let filename = cleanUpPath(str);

    if (wf && filename.toLowerCase().startsWith(wf.toLowerCase())) {
        const boundary = filename[wf.length];
        if (boundary === "/" || boundary === "\\" || boundary === undefined) {
            filename = filename.substring(wf.length + 1);
            while (filename.startsWith("/") || filename.startsWith("\\")) filename = filename.substring(1);
        }
    }
    return filename;
}

/** Returns the root path of the first VS Code workspace folder, or an empty string if none is open. */
export function getWorkspaceFolder(): string {
    const folder = workspace.workspaceFolders?.[0];
    if (!folder) return "";
    if (folder.uri.authority) return `//${folder.uri.authority}${folder.uri.path}`;
    return cleanUpPath(folder.uri.path);
}

/** Removes a leading slash from a Windows drive-letter path. */
export function cleanUpPath(filePath: string): string {
    if (filePath.startsWith("/") && filePath.startsWith(":/", 2)) {
        // Windows reports URI paths as "/c:/...".
        return filePath.substring(1);
    }
    return filePath;
}

/** Document selector matching `.rpy`/`.rpym` scripts and `*_ren.py` Python modules on disk. */
export const RENPY_DOCUMENT_SELECTOR = [
    { scheme: "file", language: "renpy" },
    { scheme: "file", pattern: "**/*_ren.py" },
];

/** True when a VS Code document is a Ren'Py script or `*_ren.py` module. */
export function isRenpyDocument(document: { languageId: string; fileName: string }): boolean {
    return document.languageId === "renpy" || document.fileName.endsWith("_ren.py");
}

/** Returns the working directory for spawning the configured Ren'Py executable. */
export function renpySpawnCwd(executablePath: string): string {
    const dir = executablePath ? path.dirname(executablePath) : "";
    return dir && dir !== "." ? dir : getWorkspaceFolder();
}
