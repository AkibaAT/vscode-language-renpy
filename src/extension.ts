// Based on https://raw.githubusercontent.com/Microsoft/vscode/master/extensions/python/src/pythonMain.ts from Microsoft vscode
//
// Licensed under MIT License. See LICENSE in the project root for license information.

import * as cp from "node:child_process";
import * as fs from "node:fs";
import { basename, relative, sep } from "node:path";

import {
    commands,
    debug,
    DebugConfigurationProviderTriggerKind,
    DebugSession,
    ExtensionContext,
    languages,
    Location,
    LogLevel,
    Position,
    Range,
    StatusBarAlignment,
    tasks,
    Uri,
    ViewColumn,
    window,
    workspace,
} from "vscode";

import { openFileAtLine } from "src/utilities/editor";
import { getWorkspaceFolder, RENPY_DOCUMENT_SELECTOR, renpySpawnCwd, stripWorkspaceFromFile } from "src/utilities/vscode-workspace";

import { EngineReport, MediaReport, requests, StoryGraph, TranslationReport, ValidationReport } from "./server/requests";
import { showAssetAudit } from "./asset-audit";
import { checkWorkspaceTrusted, Configuration, isValidExecutable } from "./configuration";
import { isDebuggable, RenpyAdapterDescriptorFactory, RenpyConfigurationProvider } from "./debugger";
import { registerDebuggerViews } from "./debugger-views";
import { registerCursorFollower } from "./follow-cursor";
import { RenpyInlineValuesProvider } from "./inline-values";
import { initializeLoggingSystems, logMessage, logToast, updateStatusBar } from "./logger";
import { disposeLspClient, getLspClient, requestFromProject, requestLabelAt, startLspClient, stopLspClient } from "./lsp-client";
import { registerMediaHover } from "./media-hover";
import { registerProjectOutline } from "./project-outline";
import { StoryGraphView } from "./story-graph-view";
import { RenpyTaskProvider } from "./task-provider";
import { TranslationView } from "./translation-view";
import { registerUpdater } from "./updater";

function isLspEnabled(): boolean {
    return workspace.getConfiguration("renpy.lsp").get<boolean>("enabled", true);
}

function registerLspViews(context: ExtensionContext): void {
    registerProjectOutline(context);
    context.subscriptions.push(...registerMediaHover());
}

/** A `Location` as it arrives in a code lens command's JSON arguments. */
interface LspLocation {
    uri: string;
    range: {
        start: { line: number; character: number };
        end: { line: number; character: number };
    };
}

export async function activate(context: ExtensionContext): Promise<void> {
    initializeLoggingSystems(context);
    updateStatusBar("$(sync~spin) Loading Ren'Py extension...");

    Configuration.initialize(context);
    registerLspViews(context);
    context.subscriptions.push(...registerUpdater(context));

    if (isLspEnabled()) {
        await startLspClient(context);
    }

    context.subscriptions.push(
        workspace.onDidChangeConfiguration((event) => {
            if (!event.affectsConfiguration("renpy.lsp.enabled")) return;
            if (isLspEnabled()) {
                void startLspClient(context);
            } else {
                void stopLspClient();
            }
        }),
        commands.registerCommand("renpy.restartLsp", async () => {
            if (!isLspEnabled()) {
                logToast(LogLevel.Info, "Ren'Py LSP is disabled via 'renpy.lsp.enabled'.");
                return;
            }
            await stopLspClient();
            await startLspClient(context);
        })
    );

    context.subscriptions.push(
        // Code lenses arrive with JSON-serialized arguments, so convert them to real VS Code objects for the built-in peek command.
        commands.registerCommand(
            "renpy.showReferences",
            async (uriString: string, position: { line: number; character: number }, locations: LspLocation[]) => {
                const uri = Uri.parse(uriString);
                const pos = new Position(position.line, position.character);
                const references = (locations ?? []).map(
                    (l) =>
                        new Location(
                            Uri.parse(l.uri),
                            new Range(
                                new Position(l.range.start.line, l.range.start.character),
                                new Position(l.range.end.line, l.range.end.character)
                            )
                        )
                );
                await window.showTextDocument(uri, { preserveFocus: false });
                await commands.executeCommand("editor.action.showReferences", uri, pos, references);
            }
        )
    );

    context.subscriptions.push(
        commands.registerCommand("renpy.checkLspConfig", async () => {
            const server = Uri.joinPath(context.extensionUri, "dist", "language-server.js").fsPath;

            const issues: string[] = [];
            if (!isLspEnabled()) issues.push("The language server is disabled by 'renpy.lsp.enabled'.");
            if (!fs.existsSync(server)) issues.push("The bundled server is missing. Reinstall the extension.");
            if (isLspEnabled() && !getLspClient()) issues.push("The language server is not running. Its output channel says why.");

            if (issues.length > 0) {
                window.showWarningMessage(`Ren'Py LSP issues:\n${issues.join("\n")}`);
                return;
            }
            const report = await requestFromProject<EngineReport>(requests.engine);
            const engine = report?.version
                ? `This project uses Ren'Py ${report.version}.`
                : "It does not know which Ren'Py release this project uses. Set renpy.targetVersion to get version checks.";
            window.showInformationMessage(`The Ren'Py language server is running. ${engine}`);
        })
    );

    context.subscriptions.push(
        commands.registerCommand("renpy.debug.runFromLabel", async (label: string, uri: string, line: number) => {
            const session = debug.activeDebugSession;
            if (isDebuggable(session)) {
                try {
                    await session.customRequest("jumpToLabel", { label });
                } catch (error) {
                    window.showErrorMessage(`Failed to jump to label '${label}': ${error}`);
                }
            } else {
                const docUri = Uri.parse(uri);
                const folder = workspace.getWorkspaceFolder(docUri) ?? workspace.workspaceFolders?.[0];
                const warpPath = folder ? relative(folder.uri.fsPath, docUri.fsPath).split(sep).join("/") : stripWorkspaceFromFile(docUri.path);
                await debug.startDebugging(folder, {
                    type: "renpy",
                    request: "launch",
                    name: `Ren'Py: Run from ${label}`,
                    command: "run",
                    args: ["--warp", `${warpPath}:${line}`],
                });
            }
        })
    );

    context.subscriptions.push(
        commands.registerCommand("renpy.validateAndRun", async () => {
            const client = getLspClient();
            if (!client) {
                logToast(LogLevel.Warning, "Ren'Py LSP is not running.");
                return;
            }

            updateStatusBar("$(sync~spin) Validating project...");
            let shouldRun = true;
            try {
                const result = (await requestFromProject<ValidationReport>(requests.validate)) ?? { errors: [], scripts: 0 };

                if (result.errors.length > 0) {
                    const items = result.errors.map((e) => ({
                        label: `$(error) ${basename(e.path)}:${e.line + 1}`,
                        description: e.message,
                        detail: workspace.asRelativePath(e.path, false),
                        error: e,
                    }));
                    const choice = await window.showWarningMessage(
                        `Found ${result.errors.length} error(s) in ${result.scripts} files. Run anyway?`,
                        { modal: false },
                        "Run Anyway",
                        "Show Errors"
                    );
                    if (choice === "Show Errors") {
                        for (const e of result.errors) {
                            logMessage(LogLevel.Error, `${e.path}:${e.line + 1}: ${e.message}`);
                        }
                        const picked = await window.showQuickPick(items, {
                            placeHolder: "Select a parse error to open",
                            matchOnDescription: true,
                            matchOnDetail: true,
                        });
                        if (picked) await openFileAtLine(Uri.file(picked.error.path), picked.error.line);
                        shouldRun = false;
                    } else if (choice !== "Run Anyway") {
                        shouldRun = false;
                    }
                } else {
                    logToast(LogLevel.Info, `No errors in ${result.scripts} files.`);
                }
            } catch (error) {
                logToast(LogLevel.Warning, `Validation failed: ${error}`);
            } finally {
                updateStatusBar("");
            }

            if (shouldRun) await commands.executeCommand("renpy.runCommand");
        })
    );

    const translationView = new TranslationView(
        context,
        () => requestFromProject<TranslationReport>(requests.translations),
        (uri, line) => openFileAtLine(uri, line, { column: ViewColumn.Beside, preview: true })
    );
    context.subscriptions.push(
        translationView,
        commands.registerCommand("renpy.checkTranslations", async () => {
            const client = getLspClient();
            if (!client) {
                logToast(LogLevel.Warning, "Ren'Py LSP is not running.");
                return;
            }

            updateStatusBar("$(sync~spin) Checking translations...");
            try {
                await translationView.show();
            } catch (error) {
                logToast(LogLevel.Warning, `Translation check failed: ${error}`);
            }
            updateStatusBar("");
        })
    );

    context.subscriptions.push(
        commands.registerCommand("renpy.auditAssets", async () => {
            const client = getLspClient();
            if (!client) {
                logToast(LogLevel.Warning, "Ren'Py LSP is not running.");
                return;
            }

            updateStatusBar("$(sync~spin) Auditing assets...");
            try {
                await showAssetAudit(() => requestFromProject<MediaReport>(requests.media));
            } catch (error) {
                logToast(LogLevel.Warning, `Asset audit failed: ${error}`);
            }
            updateStatusBar("");
        })
    );

    const storyGraphView = new StoryGraphView(
        context,
        async () => (await requestFromProject<StoryGraph>(requests.graph)) ?? { nodes: [], edges: [] },
        (uri, line, column, newTab) => openFileAtLine(uri, line, { column, preview: !newTab })
    );
    context.subscriptions.push(
        storyGraphView,
        commands.registerCommand("renpy.showDialogueGraph", async () => {
            const client = getLspClient();
            if (!client) {
                logToast(LogLevel.Warning, "Ren'Py LSP is not running.");
                return;
            }

            updateStatusBar("$(sync~spin) Building dialogue graph...");
            try {
                await storyGraphView.show();
            } catch (error) {
                logToast(LogLevel.Warning, `Dialogue graph failed: ${error}`);
            }
            updateStatusBar("");
        })
    );

    context.subscriptions.push(languages.registerInlineValuesProvider(RENPY_DOCUMENT_SELECTOR, new RenpyInlineValuesProvider()));

    registerDebuggerViews(context);
    registerCursorFollower(context);

    const migrateOldFilesCommand = commands.registerCommand("renpy.migrateOldFiles", async () => {
        if (!checkWorkspaceTrusted()) return;
        const altURIs = await workspace.findFiles("**/*.rpyc", null);
        const orphaned: Uri[] = [];
        for (const uri of altURIs) {
            const raw = uri.toString();
            if (raw.lastIndexOf("/game/") < 0) continue;
            const candidates = [Uri.parse(raw.replace(/\.rpyc$/, ".rpy")), Uri.parse(raw.replace(/\.rpyc$/, "_ren.py"))];
            let hasSource = false;
            for (const candidate of candidates) {
                try {
                    await workspace.fs.stat(candidate);
                    hasSource = true;
                    break;
                } catch {
                    // Check next candidate source path.
                }
            }
            if (!hasSource) orphaned.push(uri);
        }
        if (orphaned.length === 0) {
            logToast(LogLevel.Info, "No unused compiled (.rpyc) files found.");
            return;
        }
        const label = orphaned.length === 1 ? "1 unused .rpyc file" : `${orphaned.length} unused .rpyc files`;
        const confirm = await window.showWarningMessage(`Move ${label} to old-game?`, { modal: true }, "Move Files");
        if (confirm !== "Move Files") return;

        let moved = 0;
        for (const uri of orphaned) {
            const raw = uri.toString();
            const lastGame = raw.lastIndexOf("/game/");
            if (lastGame < 0) continue;
            const properString = `${raw.slice(0, lastGame)}/old-game/${raw.slice(lastGame + "/game/".length)}`;
            const endOfPath = properString.lastIndexOf("/");
            if (endOfPath < 0) continue;
            const properLocation = Uri.parse(properString);
            const oldDataDirectory = Uri.parse(properString.substring(0, endOfPath));
            await workspace.fs.createDirectory(oldDataDirectory);
            const data = await workspace.fs.readFile(uri);
            await workspace.fs.writeFile(properLocation, data);
            await workspace.fs.delete(uri);
            moved++;
        }
        logToast(LogLevel.Info, `Moved ${moved} unused compiled (.rpyc) file(s) to old-game.`);
    });
    context.subscriptions.push(migrateOldFilesCommand);

    // Run the workspace with the configured Ren'Py executable.
    const runStatusBar = window.createStatusBarItem("renpy-run-status", StatusBarAlignment.Right, 99);
    runStatusBar.name = "Ren'Py Running Status";
    context.subscriptions.push(runStatusBar);
    let runningGames = 0;
    const syncRunStatus = () => {
        if (runningGames > 0) {
            runStatusBar.text = "$(sync~spin) Running Ren'Py...";
            runStatusBar.show();
        } else {
            runStatusBar.hide();
        }
    };

    const runCommand = commands.registerCommand("renpy.runCommand", () => {
        runWorkspaceFolder(
            () => {
                runningGames++;
                syncRunStatus();
            },
            () => {
                runningGames = Math.max(0, runningGames - 1);
                syncRunStatus();
            }
        );
    });
    context.subscriptions.push(runCommand);

    const debuggableSessions = new Map<string, DebugSession>();
    const activeRenpyDebugSession = (): DebugSession | undefined =>
        isDebuggable(debug.activeDebugSession) ? debug.activeDebugSession : debuggableSessions.values().next().value;

    const runToLineCommand = commands.registerCommand("renpy.debug.runToLine", async () => {
        const session = activeRenpyDebugSession();
        if (!isDebuggable(session)) {
            logToast(LogLevel.Warning, "No active Ren'Py debug session.");
            return;
        }

        const editor = window.activeTextEditor;
        if (!editor) {
            return;
        }

        // VS Code lines are 0-indexed while DAP lines are 1-indexed.
        const line = editor.selection.active.line + 1;
        const path = editor.document.uri.fsPath;

        try {
            await session.customRequest("runToLine", {
                source: { path },
                line,
            });
        } catch (error) {
            logToast(LogLevel.Error, `Run to line failed: ${error}`);
        }
    });
    context.subscriptions.push(runToLineCommand);

    const jumpToLabelCommand = commands.registerCommand("renpy.debug.jumpToLabel", async () => {
        const session = activeRenpyDebugSession();
        if (!isDebuggable(session)) {
            logToast(LogLevel.Warning, "No active Ren'Py debug session.");
            return;
        }

        const editor = window.activeTextEditor;
        if (!editor) {
            logToast(LogLevel.Warning, "Open a Ren'Py script first.");
            return;
        }

        const line = editor.selection.active.line + 1;
        const path = editor.document.uri.fsPath;

        try {
            const labelName = await requestLabelAt(editor.document.uri.toString(), editor.selection.active.line);
            if (labelName) {
                await session.customRequest("jumpToLabel", { label: labelName });
                return;
            }

            const response = await session.customRequest("gotoTargets", {
                source: { path },
                line,
            });

            const targets = response.targets || [];
            if (targets.length === 0) {
                logToast(LogLevel.Warning, "No labels found.");
                return;
            }

            interface LabelItem {
                label: string;
                description: string;
                targetId: number;
            }

            const items: LabelItem[] = targets.map((t: { label: string; line: number; id: number }) => ({
                label: t.label,
                description: `Line ${t.line}`,
                targetId: t.id,
            }));

            const selected = await window.showQuickPick(items, {
                placeHolder: "Select a label to jump to",
            });

            if (selected) {
                await session.customRequest("goto", {
                    threadId: 1,
                    targetId: selected.targetId,
                });
            }
        } catch (error) {
            logToast(LogLevel.Error, `Jump to label failed: ${error}`);
        }
    });
    context.subscriptions.push(jumpToLabelCommand);

    updateStatusBar("");

    const factory = new RenpyAdapterDescriptorFactory();
    context.subscriptions.push(factory);
    context.subscriptions.push(debug.registerDebugAdapterDescriptorFactory("renpy", factory));
    context.subscriptions.push(debug.registerDebugAdapterTrackerFactory("renpy", factory));
    const provider = new RenpyConfigurationProvider();
    context.subscriptions.push(debug.registerDebugConfigurationProvider("renpy", provider));
    context.subscriptions.push(
        debug.registerDebugConfigurationProvider(
            "renpy",
            { provideDebugConfigurations: () => provider.provideDebugConfigurations() },
            DebugConfigurationProviderTriggerKind.Dynamic
        )
    );
    const syncDebuggable = () =>
        commands.executeCommand("setContext", "renpy.isDebuggable", debuggableSessions.size > 0 || isDebuggable(debug.activeDebugSession));
    if (isDebuggable(debug.activeDebugSession)) debuggableSessions.set(debug.activeDebugSession.id, debug.activeDebugSession);
    void syncDebuggable();
    context.subscriptions.push(
        debug.onDidStartDebugSession((session) => {
            if (isDebuggable(session)) debuggableSessions.set(session.id, session);
            void syncDebuggable();
        }),
        debug.onDidChangeActiveDebugSession((session) => {
            if (isDebuggable(session)) debuggableSessions.set(session.id, session);
            void syncDebuggable();
        }),
        debug.onDidTerminateDebugSession((session) => {
            debuggableSessions.delete(session.id);
            void syncDebuggable();
        })
    );

    const taskProvider = new RenpyTaskProvider();
    context.subscriptions.push(tasks.registerTaskProvider("renpy", taskProvider));

    logMessage(LogLevel.Info, "Ren'Py extension activated!");
}

export function deactivate(): Promise<void> {
    logMessage(LogLevel.Info, "Ren'Py extension deactivating.");
    return disposeLspClient();
}

function runWorkspaceFolder(onStarted: () => void, onStopped: () => void): boolean {
    if (!checkWorkspaceTrusted()) return false;

    const rpyPath = Configuration.getRenpyExecutablePath();
    if (!isValidExecutable(rpyPath)) {
        logToast(LogLevel.Error, "Ren'Py executable location not configured or is invalid.");
        return false;
    }

    const workFolder = getWorkspaceFolder();
    if (!workFolder) {
        logToast(LogLevel.Error, "Open a Ren'Py workspace folder before running Ren'Py.");
        return false;
    }

    const childProcess = cp.spawn(rpyPath, [workFolder, "run"], {
        cwd: renpySpawnCwd(rpyPath),
        env: { ...process.env },
    });
    let started = false;
    const stop = () => {
        if (!started) return;
        started = false;
        onStopped();
    };
    childProcess
        .on("spawn", () => {
            started = true;
            logMessage(LogLevel.Info, "Ren'Py is running successfully.");
            onStarted();
        })
        .on("error", (error) => {
            stop();
            logToast(LogLevel.Error, `Failed to run Ren'Py: ${error.message}`);
        })
        .on("exit", () => {
            stop();
        });
    childProcess.stdout.on("data", (data) => {
        logMessage(LogLevel.Info, `Ren'Py stdout: ${data}`);
    });
    childProcess.stderr.on("data", (data) => {
        logMessage(LogLevel.Error, `Ren'Py stderr: ${data}`);
    });

    return true;
}
