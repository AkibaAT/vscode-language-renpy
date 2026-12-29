import * as fs from "node:fs";

import { ConfigurationTarget, ExtensionContext, LogLevel, workspace, WorkspaceConfiguration } from "vscode";

import { logToast } from "./logger";

/**
 * Reports whether the extension may launch Ren'Py on the workspace. Running Ren'Py executes the game's Python code,
 * so it is refused in Restricted Mode (an untrusted workspace), with an error toast explaining why.
 */
export function checkWorkspaceTrusted(): boolean {
    if (workspace.isTrusted) {
        return true;
    }

    logToast(LogLevel.Error, "Ren'Py can't be run on an untrusted workspace. Trust the workspace to enable this.");
    return false;
}

export function isValidExecutable(renpyExecutableLocation: string): boolean {
    if (!renpyExecutableLocation) {
        return false;
    }
    try {
        return fs.statSync(renpyExecutableLocation).isFile();
    } catch {
        return false;
    }
}

export class Configuration {
    public static initialize(context: ExtensionContext) {
        // Hide compiled files if the setting is enabled.
        const config = workspace.getConfiguration("renpy");
        if (config?.excludeCompiledFilesFromWorkspace) {
            this.excludeCompiledFilesConfig();
        }

        // Listen for configuration changes.
        context.subscriptions.push(
            workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration("renpy.excludeCompiledFilesFromWorkspace")) {
                    if (workspace.getConfiguration("renpy").get("excludeCompiledFilesFromWorkspace")) {
                        this.excludeCompiledFilesConfig();
                    }
                }
            })
        );
    }

    public static getRenpyExecutablePath(): string {
        const config = workspace.getConfiguration("renpy");
        return config.get<string>("renpyExecutableLocation") || "";
    }

    private static excludeCompiledFilesConfig() {
        if (!workspace.isTrusted || !workspace.workspaceFolders?.length) return;
        const renpyExclude = ["**/*.rpyc", "**/*.rpa", "**/*.rpymc", "game/cache/"];
        const config = workspace.getConfiguration("files");
        const workspaceExclude = config.inspect<WorkspaceConfiguration>("exclude");
        const exclude = { ...workspaceExclude?.workspaceValue };
        let changed = false;
        for (const element of renpyExclude) {
            if (!(element in exclude)) {
                Object.assign(exclude, { [element]: true });
                changed = true;
            }
        }
        if (changed) {
            void Promise.resolve(config.update("exclude", exclude, ConfigurationTarget.Workspace)).catch(() => undefined);
        }
    }
}
