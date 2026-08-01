import * as fs from "fs";
import * as path from "path";
import { commands, ExtensionContext, LogLevel, LogOutputChannel, StatusBarAlignment, window, workspace } from "vscode";
import { LanguageClient, LanguageClientOptions, ServerOptions, State, TransportKind } from "vscode-languageclient/node";

import { logMessage } from "./logger";

let client: LanguageClient | undefined;
let statusBarItem: ReturnType<typeof window.createStatusBarItem> | undefined;
let outputChannel: LogOutputChannel | undefined;

export function getLspClient(): LanguageClient | undefined {
    return client;
}

export function getLspOutputChannel(): LogOutputChannel {
    if (!outputChannel) {
        outputChannel = window.createOutputChannel("Ren'Py LSP", { log: true });
    }
    return outputChannel;
}

function updateStatusBar(state: State): void {
    if (!statusBarItem) {
        statusBarItem = window.createStatusBarItem("renpy-lsp-status", StatusBarAlignment.Right, 100);
        statusBarItem.command = "renpy.restartLsp";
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

/**
 * Find the SDK's Python interpreter from the SDK path.
 * Looks for lib/py3-{platform}/python (Linux/Mac) or python.exe (Windows).
 */
export function findSdkPython(sdkPath: string): string | undefined {
    const libDir = path.join(sdkPath, "lib");
    if (!fs.existsSync(libDir)) return undefined;

    // The SDK ships one interpreter directory per target platform
    // (py3-linux-x86_64, py3-linux-aarch64, py3-mac-universal, ...);
    // only the one matching the host can actually execute.
    const platformToken = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
    const archToken = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;

    const entries = fs.readdirSync(libDir).filter((e) => e.startsWith("py3-"));
    const preferred = [`py3-${platformToken}-${archToken}`, `py3-${platformToken}-universal`];
    const candidates = [
        ...preferred.filter((e) => entries.includes(e)),
        ...entries.filter((e) => e.includes(`-${platformToken}-`) && !preferred.includes(e)),
    ];
    for (const entry of candidates) {
        const pythonPath = path.join(libDir, entry, process.platform === "win32" ? "python.exe" : "python");
        if (fs.existsSync(pythonPath)) return pythonPath;
    }
    return undefined;
}

/**
 * Auto-detect the Ren'Py SDK path.
 *
 * The SDK is the directory holding the launcher, so `renpyExecutableLocation`
 * identifies it and no separate setting is needed.
 */
export function detectSdkPath(): string | undefined {
    const config = workspace.getConfiguration("renpy");

    // 1. From renpyExecutableLocation (e.g., /path/to/renpy/renpy.sh → /path/to/renpy)
    const execPath = config.get<string>("renpyExecutableLocation", "");
    if (execPath) {
        const sdkDir = path.dirname(execPath);
        if (fs.existsSync(path.join(sdkDir, "renpy"))) return sdkDir;
    }

    // 2. Walk up from workspace root looking for renpy/ directory
    const folders = workspace.workspaceFolders;
    if (folders && folders.length > 0) {
        let dir = folders[0].uri.fsPath;
        for (let i = 0; i < 5; i++) {
            if (fs.existsSync(path.join(dir, "renpy", "lexer.py"))) return dir;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }

    return undefined;
}

export function registerLspConfigurationListener(context: ExtensionContext): void {
    context.subscriptions.push(
        workspace.onDidChangeConfiguration(async (event) => {
            if (!event.affectsConfiguration("renpy.lsp.enabled")) return;

            const action = await window.showInformationMessage(
                "Reload the window to apply the Ren'Py language server setting.",
                "Reload Window"
            );
            if (action === "Reload Window") {
                await commands.executeCommand("workbench.action.reloadWindow");
            }
        })
    );
}

/**
 * Start the language server.
 *
 * @returns whether the server is running. The caller registers the
 * extension's own providers when it is not, so a workspace without a
 * reachable SDK keeps the features the server would have taken over.
 */
export async function startLspClient(context: ExtensionContext): Promise<boolean> {
    const sdkPath = detectSdkPath();

    if (!sdkPath) {
        logMessage(LogLevel.Warning, "Ren'Py LSP: Could not find Ren'Py SDK. Set renpy.renpyExecutableLocation.");
        return false;
    }

    const interpreter = findSdkPython(sdkPath);
    if (!interpreter) {
        logMessage(LogLevel.Warning, `Ren'Py LSP: No Python interpreter found in ${sdkPath}.`);
        return false;
    }

    // The server ships with the extension and is versioned alongside it.
    // The SDK supplies only the engine it parses with, never the server.
    const serverEntry = path.join(context.extensionPath, "dist", "server", "__main__.py");
    if (!fs.existsSync(serverEntry)) {
        logMessage(LogLevel.Error, `Ren'Py LSP: Server not found at ${serverEntry}. Run scripts/build-server.sh.`);
        return false;
    }

    const serverOptions: ServerOptions = {
        command: interpreter,
        args: [serverEntry, sdkPath],
        options: {
            cwd: sdkPath,
            env: { ...process.env, PYTHONPATH: sdkPath, RENPY_LSP_RENPY_BASE: sdkPath },
        },
        transport: TransportKind.stdio,
    };

    logMessage(LogLevel.Info, `Ren'Py LSP: SDK path: ${sdkPath}`);
    logMessage(LogLevel.Info, `Ren'Py LSP: Interpreter: ${interpreter}`);

    const serverInfoPath = path.join(context.extensionPath, "dist", "server", "SERVER_INFO.json");
    if (fs.existsSync(serverInfoPath)) {
        try {
            logMessage(LogLevel.Info, `Ren'Py LSP: Server build: ${fs.readFileSync(serverInfoPath, "utf8").trim()}`);
        } catch (error) {
            logMessage(LogLevel.Warning, `Ren'Py LSP: Could not read server metadata: ${error}`);
        }
    }

    const clientOptions: LanguageClientOptions = {
        documentSelector: [{ scheme: "file", language: "renpy" }],
        outputChannel: getLspOutputChannel(),
        synchronize: {
            // Script sources plus the media extensions the server's asset
            // index mirrors from the engine's images/ and audio/ scans.
            fileEvents: workspace.createFileSystemWatcher(
                "**/*{.rpy,.rpym,_ren.py,.jpg,.jpeg,.png,.webp,.avif,.svg,.wav,.mp2,.mp3,.ogg,.opus,.flac}"
            ),
        },
        initializationOptions: {
            renpyBase: sdkPath,
        },
    };

    client = new LanguageClient("renpy-lsp", "Ren'Py Language Server", serverOptions, clientOptions);

    client.onDidChangeState((e) => {
        updateStatusBar(e.newState);
    });

    try {
        updateStatusBar(State.Starting);
        await client.start();
        updateStatusBar(State.Running);
        logMessage(LogLevel.Info, "Ren'Py LSP: Started successfully.");
    } catch (error) {
        updateStatusBar(State.Stopped);
        logMessage(LogLevel.Error, `Ren'Py LSP: Failed to start: ${error}`);
        client = undefined;
    }

    if (statusBarItem) {
        context.subscriptions.push(statusBarItem);
    }

    return client !== undefined;
}

export async function stopLspClient(): Promise<void> {
    if (client) {
        await client.stop();
        client = undefined;
        updateStatusBar(State.Stopped);
        logMessage(LogLevel.Info, "Ren'Py LSP: Stopped.");
    }
}
