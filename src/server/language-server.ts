import { fileURLToPath, pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";

import {
    ClientCapabilities,
    CodeLensRefreshRequest,
    Connection,
    createConnection,
    Diagnostic,
    DiagnosticSeverity,
    Location as ProtocolLocation,
    LSPErrorCodes,
    ProposedFeatures,
    ResponseError,
    TextDocumentIdentifier,
    TextDocumentSyncKind,
    TextEdit,
} from "vscode-languageserver/node";

import { Location, Problem, Project, RenameError, Script } from "src/analysis/project";
import { versionProblems } from "src/features/compatibility";
import { CheckSettings, defaultChecks, nameProblems, withTabLevel } from "src/features/name-problems";
import { pythonProblemsAsync } from "src/features/python-problems";

import { featureCapabilities, registerFeatures } from "./language-features";
import { findSdkPython, PythonWorker } from "./python-worker";
import { notifications, WorkspaceTrustParams } from "./requests";
import { isScript, Workspace } from "./workspace";

interface DiagnosticSettings extends Partial<CheckSettings> {
    diagnosticMode?: string;
}

const PAUSE = 200;

class LanguageServer {
    private readonly workspace = new Workspace();
    private readonly pythonWorker = new PythonWorker();
    private readonly uris = new Map<string, string>();
    private readonly published = new Map<string, { text: string; uri: string }>();
    private readonly changed = new Set<string>();
    private folders: string[] = [];
    private ready: Promise<unknown> = Promise.resolve();
    private timer: NodeJS.Timeout | undefined;
    private publishSeq = 0;
    private readonly closeListeners: ((uri: string) => void)[] = [];
    private isTrusted = false;
    private executable = "";
    private isWorkspaceMode = false;
    private showAutomaticImages = true;
    private checks = defaultChecks;
    private clientWorkspace: NonNullable<ClientCapabilities["workspace"]> = {};

    constructor(private readonly connection: Connection) {
        connection.onInitialize(({ workspaceFolders, capabilities, initializationOptions }) => {
            const init = initializationOptions as Partial<WorkspaceTrustParams> | undefined;
            this.isTrusted = init?.isTrusted === true;
            this.clientWorkspace = capabilities.workspace ?? {};
            this.folders = (workspaceFolders ?? []).flatMap(({ uri }) => pathOf(uri) ?? []);
            return {
                capabilities: {
                    textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental },
                    definitionProvider: true,
                    referencesProvider: true,
                    renameProvider: { prepareProvider: true },
                    ...featureCapabilities,
                    workspace: {
                        workspaceFolders: { supported: true, changeNotifications: capabilities.workspace?.workspaceFolders ?? false },
                    },
                },
                serverInfo: { name: "Ren'Py Language Server" },
            };
        });

        connection.onInitialized(() => {
            this.queue(async () => {
                await this.readSettings().catch((error: unknown) => this.connection.console.warn(`Could not read settings: ${error}`));
                await Promise.all(this.folders.map((folder) => this.workspace.addFolder(folder)));
            });
            if (!this.clientWorkspace.workspaceFolders) return;
            connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) =>
                this.queue(async () => {
                    for (const { uri } of removed) {
                        const folder = pathOf(uri);
                        if (folder) this.workspace.removeFolder(folder);
                    }
                    for (const { uri } of added) {
                        const folder = pathOf(uri);
                        if (folder) await this.workspace.addFolder(folder);
                    }
                })
            );
        });

        connection.onDidChangeConfiguration(() =>
            this.queue(async () => {
                await this.readSettings();
                this.refreshViews();
            })
        );

        connection.onNotification(notifications.workspaceTrust, (params: Partial<WorkspaceTrustParams> | undefined) => {
            this.queue(() => {
                this.isTrusted = params?.isTrusted === true;
                this.configurePythonWorker();
            });
        });

        connection.onDidOpenTextDocument(({ textDocument: { uri, text } }) => {
            const file = pathOf(uri);
            if (!file || !isScript(file)) return;
            this.queue(() => {
                this.uris.set(file, uri);
                this.workspace.openScript(file, text);
            });
        });

        connection.onDidChangeTextDocument(({ textDocument: { uri }, contentChanges }) => {
            const file = pathOf(uri);
            if (!file || !isScript(file)) return;
            this.queue(() => {
                this.changed.add(file);
                const changes = contentChanges.map((change) => ({ range: "range" in change ? change.range : null, text: change.text }));
                this.workspace.projectOf(file)?.change(file, changes);
            });
        });

        connection.onDidCloseTextDocument(({ textDocument: { uri } }) => {
            const file = pathOf(uri);
            this.queue(async () => {
                this.closeListeners.forEach((listener) => listener(uri));
                if (file) {
                    this.uris.delete(file);
                    await this.workspace.closeScript(file);
                }
            });
        });

        connection.onDidChangeWatchedFiles(({ changes }) =>
            this.queue(async () => {
                for (const { uri } of changes) {
                    const file = pathOf(uri);
                    if (file) await this.workspace.reload(file);
                }
                this.refreshViews();
            })
        );

        connection.onDefinition((params) =>
            this.answer(params.textDocument, (project, script) =>
                project.definition(script.path, params.position).map((place) => this.location(place))
            )
        );

        connection.onReferences((params) =>
            this.answer(params.textDocument, (project, { path: file }) =>
                project.references(file, params.position, params.context.includeDeclaration).map((place) => this.location(place))
            )
        );

        connection.onPrepareRename((params) =>
            this.answer(params.textDocument, (project, { path: file }) => {
                const { start, end, name } = project.renameTarget(file, params.position);
                return { range: { start, end }, placeholder: name };
            })
        );

        connection.onRenameRequest((params) =>
            this.answer(params.textDocument, (project, { path: file }) => {
                const { edits, changedDialogue } = project.rename(file, params.position, params.newName);
                const changes: Record<string, TextEdit[]> = {};
                for (const { path, start, end, text } of edits) (changes[this.uri(path)] ??= []).push({ range: { start, end }, newText: text });
                if (changedDialogue > 0) {
                    const lines = changedDialogue === 1 ? "1 dialogue line" : `${changedDialogue} dialogue lines`;
                    connection.window.showWarningMessage(
                        `This rename changes ${lines}. Ren'Py matches translations by the text of a line, so generate translations again for them.`
                    );
                }
                return { changes };
            })
        );

        connection.onShutdown(() => this.shutdown());
        connection.onExit(() => this.shutdown());

        registerFeatures(connection, {
            answer: (document, respond) => this.answer(document, respond),
            completionOptions: () => ({ showAutomaticImages: this.showAutomaticImages }),
            problems: (file) => this.problems(file),
            projects: async () => {
                await this.waitUntilReady();
                this.settle();
                return [...this.workspace.all];
            },
            uri: (path) => this.uri(path),
            location: (place) => this.location(place),
            pathOf,
            onClose: (listener) => {
                this.closeListeners.push(listener);
            },
        });
    }

    start(): void {
        this.connection.listen();
    }

    private shutdown(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.pythonWorker.dispose();
    }

    // Enqueues tasks sequentially so requests observe prior edits.
    private queue(task: () => unknown): void {
        this.ready = this.ready.then(task).catch((error: unknown) => this.connection.console.error(String(error)));
        this.schedule();
    }

    // Waits until all queued tasks (including any enqueued while waiting) have finished.
    private async waitUntilReady(): Promise<void> {
        let current = this.ready;
        for (;;) {
            await current;
            if (this.ready === current) return;
            current = this.ready;
        }
    }

    private async answer<Result>(
        document: TextDocumentIdentifier,
        respond: (project: Project, script: Script) => Result | Promise<Result>
    ): Promise<Result | ResponseError<void> | null> {
        await this.waitUntilReady();
        this.settle();
        const file = pathOf(document.uri);
        const project = file ? this.workspace.projectOf(file) : undefined;
        const script = file ? project?.script(file) : undefined;
        if (!project || !script) return null;
        try {
            return await respond(project, script);
        } catch (error) {
            if (error instanceof RenameError) return new ResponseError(LSPErrorCodes.RequestFailed, error.message);
            throw error;
        }
    }

    // Refreshes views that depend on other scripts.
    private refreshViews(): void {
        const { languages } = this.connection;
        if (this.clientWorkspace.codeLens?.refreshSupport) void this.connection.sendRequest(CodeLensRefreshRequest.type);
        if (this.clientWorkspace.semanticTokens?.refreshSupport) languages.semanticTokens.refresh();
        if (this.clientWorkspace.inlayHint?.refreshSupport) void languages.inlayHint.refresh();
    }

    private async readSettings(): Promise<void> {
        const sections = ["renpy.diagnostics", "renpy.targetVersion", "renpy.renpyExecutableLocation", "renpy.showAutomaticImagesInCompletion"];
        const values = (await this.connection.workspace.getConfiguration(sections.map((section) => ({ section })))) as unknown[];
        const [diagnostics, targetVersion, executable, showAutomaticImages] = values as [
            DiagnosticSettings | null,
            string | null,
            string | null,
            boolean | null,
        ];
        this.isWorkspaceMode = diagnostics?.diagnosticMode === "workspace";
        this.showAutomaticImages = showAutomaticImages ?? true;
        this.checks = { ...defaultChecks, ...diagnostics };
        this.executable = executable ?? "";
        this.workspace.configure({ targetVersion: targetVersion ?? "", executable: this.executable });
        this.configurePythonWorker();
    }

    private configurePythonWorker(): void {
        this.pythonWorker.configure(this.isTrusted ? findSdkPython(this.executable) : null);
    }

    private schedule(): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            void this.waitUntilReady()
                .then(() => this.publish())
                .catch((error: unknown) => this.connection.console.error(String(error)));
        }, PAUSE);
    }

    private settle(): void {
        for (const file of this.changed) this.workspace.projectOf(file)?.settle(file);
        this.changed.clear();
    }

    private async publish(): Promise<void> {
        const seq = ++this.publishSeq;
        this.settle();

        const shown = this.isWorkspaceMode
            ? [...this.workspace.all].filter((project) => !project.isEngine).flatMap((project) => project.paths)
            : this.workspace.openPaths;
        const current = new Set(shown);
        for (const file of this.published.keys()) if (!current.has(file)) this.send(file, []);
        for (const file of current) {
            const problems = await this.problems(file);
            if (seq !== this.publishSeq) return;
            this.send(file, problems);
        }
    }

    private async problems(file: string): Promise<Problem[]> {
        const project = this.workspace.projectOf(file);
        const script = project?.script(file);
        if (!project || !script) return [];
        const python = await pythonProblemsAsync(project, script, this.pythonWorker);
        return [
            ...withTabLevel(project.problems(file), script, this.checks.warnOnIndentationAndSpacingIssues),
            ...nameProblems(project, script, this.checks),
            ...python,
            ...versionProblems(project, script),
        ];
    }

    private send(file: string, problems: Problem[]): void {
        const diagnostics = problems.map(toDiagnostic);
        const text = JSON.stringify(diagnostics);
        const previous = this.published.get(file);
        if ((previous?.text ?? "[]") === text) return;
        const uri = diagnostics.length > 0 ? this.uri(file) : (previous?.uri ?? this.uri(file));
        if (diagnostics.length > 0) this.published.set(file, { text, uri });
        else this.published.delete(file);
        void this.connection.sendDiagnostics({ uri, diagnostics });
    }

    private uri(file: string): string {
        return this.uris.get(file) ?? pathToFileURL(file).href;
    }

    private location({ path, start, end }: Location): ProtocolLocation {
        return { uri: this.uri(path), range: { start, end } };
    }
}

function pathOf(uri: string): string | null {
    if (!uri.startsWith("file:")) return null;
    try {
        // Drive letters arrive in either case on Windows.
        return fileURLToPath(uri).replace(/^[a-z]:/, (drive) => drive.toUpperCase());
    } catch {
        return null;
    }
}

function toDiagnostic({ start, end, message, severity, code }: Problem): Diagnostic {
    return {
        range: { start, end },
        message,
        code,
        severity: severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
        source: "renpy",
    };
}

// Prompt GC periodically after edits so V8 memory does not balloon.
setFlagsFromString("--heap-growing-percent=40");
new LanguageServer(createConnection(ProposedFeatures.all)).start();
