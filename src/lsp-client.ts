import * as path from "node:path";

import {
    CancellationToken,
    Disposable,
    Event,
    EventEmitter,
    ExtensionContext,
    LogLevel,
    LogOutputChannel,
    StatusBarAlignment,
    window,
    workspace,
} from "vscode";
import { LanguageClient, LanguageClientOptions, ServerOptions, State, TransportKind } from "vscode-languageclient/node";

import { ALL_MEDIA_EXTENSIONS } from "src/utilities/media-extensions";
import { RENPY_DOCUMENT_SELECTOR } from "src/utilities/vscode-workspace";

import {
    InlineValuesParams,
    InlineValueVariable,
    LabelAtParams,
    MediaHoverParams,
    MediaHoverTarget,
    notifications,
    ProjectParams,
    requests,
} from "./server/requests";
import { logMessage } from "./logger";

const WATCH_EXTENSIONS = [".rpy", ".rpym", "_ren.py", ...ALL_MEDIA_EXTENSIONS.flatMap((ext) => [`.${ext}`, `.${ext.toUpperCase()}`])].join(",");

let client: LanguageClient | undefined;
let startPromise: Promise<boolean> | undefined;
let statusBarItem: ReturnType<typeof window.createStatusBarItem> | undefined;
let outputChannel: LogOutputChannel | undefined;
let fileWatcher: Disposable | undefined;
let stateListener: Disposable | undefined;
let trustListener: Disposable | undefined;
const stateEmitter = new EventEmitter<State>();

/** Fires whenever the language server transitions between lifecycle states. */
export const onLspStateChange: Event<State> = stateEmitter.event;

export function getLspClient(): LanguageClient | undefined {
    return client;
}

/** Sends a custom project-level request for the active editor's project. */
export async function requestFromProject<Result>(method: string): Promise<Result | null> {
    if (!client) return null;
    const params: ProjectParams = { uri: window.activeTextEditor?.document.uri.toString() ?? null };
    try {
        return (await client.sendRequest<Result | null>(method, params)) ?? null;
    } catch {
        return null;
    }
}

/** Asks the server for a media hover target at a script position. */
export async function requestMediaHover(uri: string, position: { line: number; character: number }): Promise<MediaHoverTarget | null> {
    if (!client) return null;
    const params: MediaHoverParams = { uri, position };
    try {
        return (await client.sendRequest<MediaHoverTarget | null>(requests.mediaHover, params)) ?? null;
    } catch {
        return null;
    }
}

/** Asks the server for debugger inline variable lookups in a line range. */
export async function requestInlineValues(
    uri: string,
    firstLine: number,
    lastLine: number,
    token?: CancellationToken
): Promise<InlineValueVariable[]> {
    if (!client) return [];
    const params: InlineValuesParams = { uri, firstLine, lastLine };
    try {
        return (await client.sendRequest<InlineValueVariable[] | null>(requests.inlineValues, params, token)) ?? [];
    } catch {
        return [];
    }
}

/** Asks the server for the full name of a label declared on a 0-indexed line. */
export async function requestLabelAt(uri: string, line: number): Promise<string | null> {
    if (!client) return null;
    const params: LabelAtParams = { uri, line };
    try {
        return (await client.sendRequest<string | null>(requests.labelAt, params)) ?? null;
    } catch {
        return null;
    }
}

function getLspOutputChannel(): LogOutputChannel {
    if (!outputChannel) {
        outputChannel = window.createOutputChannel("Ren'Py LSP", { log: true });
    }
    return outputChannel;
}

function updateStatusBar(state: State, context?: ExtensionContext): void {
    if (!statusBarItem) {
        const item = window.createStatusBarItem("renpy-lsp-status", StatusBarAlignment.Right, 100);
        item.command = "renpy.restartLsp";
        statusBarItem = item;
        if (context) {
            context.subscriptions.push(
                new Disposable(() => {
                    item.dispose();
                    if (statusBarItem === item) statusBarItem = undefined;
                })
            );
        }
    }
    switch (state) {
        case State.Running:
            statusBarItem.text = "$(check) Ren'Py LSP";
            statusBarItem.tooltip = "Ren'Py Language Server is running";
            break;
        case State.Starting:
            statusBarItem.text = "$(sync~spin) Ren'Py LSP";
            statusBarItem.tooltip = "Ren'Py Language Server is starting...";
            break;
        default:
            statusBarItem.text = "$(circle-slash) Ren'Py LSP";
            statusBarItem.tooltip = "Ren'Py Language Server is stopped";
            break;
    }
    statusBarItem.show();
}

/** Starts the language server and returns true on success. */
export function startLspClient(context: ExtensionContext): Promise<boolean> {
    if (startPromise) return startPromise;
    startPromise = startLspClientInner(context).finally(() => {
        startPromise = undefined;
    });
    return startPromise;
}

async function startLspClientInner(context: ExtensionContext): Promise<boolean> {
    await stopRunningClient();
    const module = path.join(context.extensionPath, "dist", "language-server.js");
    const serverOptions: ServerOptions = {
        run: { module, transport: TransportKind.ipc },
        debug: { module, transport: TransportKind.ipc, options: { execArgv: ["--nolazy", "--inspect=6019"] } },
    };
    const watcher = workspace.createFileSystemWatcher(`**/*{${WATCH_EXTENSIONS}}`);
    fileWatcher = watcher;
    const clientOptions: LanguageClientOptions = {
        documentSelector: RENPY_DOCUMENT_SELECTOR,
        outputChannel: getLspOutputChannel(),
        initializationOptions: { isTrusted: workspace.isTrusted },
        synchronize: {
            configurationSection: [
                "renpy.diagnostics",
                "renpy.targetVersion",
                "renpy.renpyExecutableLocation",
                "renpy.showAutomaticImagesInCompletion",
            ],
            fileEvents: watcher,
        },
    };

    const next = new LanguageClient("renpy-lsp", "Ren'Py Language Server", serverOptions, clientOptions);
    client = next;
    stateListener = next.onDidChangeState(({ newState }) => {
        updateStatusBar(newState, context);
        stateEmitter.fire(newState);
    });
    try {
        await next.start();
        trustListener = workspace.onDidGrantWorkspaceTrust(() => {
            if (client === next) {
                void next.sendNotification(notifications.workspaceTrust, { isTrusted: true });
            }
        });
        return true;
    } catch (error) {
        logMessage(LogLevel.Error, `Ren'Py LSP: Failed to start: ${error}`);
        if (client === next) client = undefined;
        trustListener?.dispose();
        trustListener = undefined;
        stateListener?.dispose();
        stateListener = undefined;
        fileWatcher?.dispose();
        fileWatcher = undefined;
        if (statusBarItem) updateStatusBar(State.Stopped);
        stateEmitter.fire(State.Stopped);
        await next.dispose().catch(() => undefined);
        return false;
    }
}

async function stopRunningClient(): Promise<void> {
    trustListener?.dispose();
    trustListener = undefined;
    fileWatcher?.dispose();
    fileWatcher = undefined;
    stateListener?.dispose();
    stateListener = undefined;
    if (client) {
        const running = client;
        client = undefined;
        await running.stop();
        logMessage(LogLevel.Info, "Ren'Py LSP: Stopped.");
    }
    if (statusBarItem) updateStatusBar(State.Stopped);
}

export async function stopLspClient(): Promise<void> {
    if (startPromise) await startPromise.catch(() => undefined);
    await stopRunningClient();
}

/** Stops the language server and disposes its persistent output channel during extension deactivation. */
export async function disposeLspClient(): Promise<void> {
    await stopLspClient();
    outputChannel?.dispose();
    outputChannel = undefined;
}
