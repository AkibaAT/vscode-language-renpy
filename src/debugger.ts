import * as cp from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

import { DebugSession, ExitedEvent, InitializedEvent, OutputEvent, TerminatedEvent } from "@vscode/debugadapter";
import type { DebugProtocol } from "@vscode/debugprotocol";
import * as vscode from "vscode";

import { getWorkspaceFolder, isRenpyDocument, renpySpawnCwd } from "src/utilities/vscode-workspace";

import { checkWorkspaceTrusted, Configuration, isValidExecutable } from "./configuration";
import { logMessage, logToast } from "./logger";

/** Directories that may hold the Ren'Py SDK root for `executable`. */
export function sdkRoots(executable: string): string[] {
    let resolved = executable;
    try {
        resolved = realpathSync(executable);
    } catch {
        // Fall back to the provided path when it cannot be canonicalized.
    }
    const dir = path.dirname(resolved);
    const roots = [dir];
    if (/[\\/][^\\/]+\.app[\\/]Contents[\\/]MacOS$/i.test(dir)) {
        roots.push(path.resolve(dir, "../../.."));
    }
    return roots;
}

/** True if the SDK at `executable` supports the debug server. */
export function supportsDebugServer(executable: string): boolean {
    if (executable === "") return false;
    for (const root of sdkRoots(executable)) {
        try {
            const text = readFileSync(path.join(root, "renpy", "arguments.py"), "utf8");
            if (/["']--debug-server["']/.test(text)) return true;
        } catch {
            // Try next candidate SDK root.
        }
    }
    return false;
}

interface RenpyLaunchConfig extends vscode.DebugConfiguration {
    command?: string;
    args?: string[];
    debugServer?: boolean;
    debugPort?: number;
    waitForClient?: boolean;
}

interface RenpyAttachConfig extends vscode.DebugConfiguration {
    host?: string;
    port?: number;
}

/** Returns whether a session is connected to Ren'Py's debug server. */
export function isDebuggable(session: vscode.DebugSession | undefined): session is vscode.DebugSession {
    return session?.type === "renpy" && (session.configuration.request === "attach" || session.configuration.debugServer === true);
}

/** Runs a game without a debugger. */
export class RunSession extends DebugSession {
    private game: cp.ChildProcess | null = null;

    constructor(private readonly startGame: () => cp.ChildProcess) {
        super();
    }

    protected override initializeRequest(response: DebugProtocol.InitializeResponse): void {
        response.body = { supportTerminateDebuggee: true };
        this.sendResponse(response);
        this.sendEvent(new InitializedEvent());
    }

    protected override launchRequest(response: DebugProtocol.LaunchResponse): void {
        const game = this.startGame();
        this.game = game;
        game.stdout?.on("data", (data) => this.sendEvent(new OutputEvent(String(data), "stdout")));
        game.stderr?.on("data", (data) => this.sendEvent(new OutputEvent(String(data), "stderr")));
        game.on("error", (error) => {
            this.sendEvent(new OutputEvent(`${error}\n`, "stderr"));
            this.sendEvent(new TerminatedEvent());
        });
        game.on("exit", (code) => {
            this.game = null;
            this.sendEvent(new ExitedEvent(code ?? 1));
            this.sendEvent(new TerminatedEvent());
        });
        this.sendResponse(response);
    }

    protected override disconnectRequest(response: DebugProtocol.DisconnectResponse, args: DebugProtocol.DisconnectArguments): void {
        if (args.terminateDebuggee !== false) {
            // Ren'Py answers gentler signals with a dialog.
            this.game?.kill("SIGKILL");
        }
        this.sendResponse(response);
    }
}

/** Timeout (ms) to wait for a game to exit gracefully. */
const QUIT_DELAY = 1000;

export class RenpyAdapterDescriptorFactory implements vscode.DebugAdapterDescriptorFactory, vscode.DebugAdapterTrackerFactory {
    // Active game processes with a debug server, keyed by session ID.
    private readonly games = new Map<string, cp.ChildProcess>();
    private readonly killTimers = new Map<string, NodeJS.Timeout>();

    async createDebugAdapterDescriptor(session: vscode.DebugSession): Promise<vscode.DebugAdapterDescriptor | undefined> {
        const config = session.configuration;

        logMessage(vscode.LogLevel.Info, `Debug session starting - request type: ${config.request}, config: ${JSON.stringify(config)}`);

        if (config.request === "attach") {
            if (!checkWorkspaceTrusted()) {
                return undefined;
            }
            const attachConfig = config as RenpyAttachConfig;
            const host = attachConfig.host || "127.0.0.1";
            const port = attachConfig.port || 5678;

            logMessage(vscode.LogLevel.Info, `Attaching to Ren'Py DAP server at ${host}:${port}`);
            return new vscode.DebugAdapterServer(port, host);
        } else if (config.request === "launch") {
            if (!checkWorkspaceTrusted()) {
                return undefined;
            }
            const launchConfig = config as RenpyLaunchConfig;
            const rpyPath = Configuration.getRenpyExecutablePath();

            if (!rpyPath) {
                throw new Error(
                    "Ren'Py executable not configured. Go to Settings and set 'renpy.renpyExecutableLocation' to your Ren'Py executable path (e.g., /path/to/renpy.sh or renpy.exe)."
                );
            } else if (!isValidExecutable(rpyPath)) {
                throw new Error(`Ren'Py executable not found at: ${rpyPath}. Check that the path in 'renpy.renpyExecutableLocation' is correct.`);
            }

            if (!launchConfig.debugServer) {
                return new vscode.DebugAdapterInlineImplementation(
                    new RunSession(() => this.spawnRenpy(rpyPath, launchConfig, session.workspaceFolder))
                );
            }

            const debugPort = launchConfig.debugPort || 5678;
            if (await this.tryConnect("127.0.0.1", debugPort)) {
                throw new Error(
                    `Port ${debugPort} is already in use. Close the running Ren'Py debug server or choose another 'debugPort' in launch.json.`
                );
            }
            const childProcess = this.spawnRenpy(rpyPath, launchConfig, session.workspaceFolder);
            this.games.set(session.id, childProcess);
            let exited = false;
            let stderrTail = "";
            const exitListeners = new Set<() => void>();
            const markExited = () => {
                if (exited) return;
                exited = true;
                this.games.delete(session.id);
                const timer = this.killTimers.get(session.id);
                if (timer) {
                    clearTimeout(timer);
                    this.killTimers.delete(session.id);
                }
                for (const listener of exitListeners) listener();
                exitListeners.clear();
            };

            childProcess.on("error", (error) => {
                markExited();
                logMessage(vscode.LogLevel.Error, `Ren'Py spawn error: ${error}`);
            });

            childProcess.on("exit", (code) => {
                markExited();
                logMessage(vscode.LogLevel.Info, `Ren'Py exited with code ${code}`);
            });

            childProcess.stdout.on("data", (data) => {
                const output = data.toString();
                logMessage(vscode.LogLevel.Info, `Ren'Py: ${output}`);
            });

            childProcess.stderr.on("data", (data) => {
                const output = data.toString();
                stderrTail = (stderrTail + output).slice(-2048);
                logMessage(vscode.LogLevel.Error, `Ren'Py stderr: ${output}`);
            });

            const connected = await this.waitForDapServer("127.0.0.1", debugPort, 30000, () => exited, exitListeners);
            if (!connected) {
                if (!exited) childProcess.kill("SIGKILL");
                const detail = stderrTail.trim();
                const suffix = detail ? `\n${detail}` : "";
                throw new Error(
                    exited
                        ? `Ren'Py exited before starting its DAP server on port ${debugPort}.${suffix}`
                        : `Failed to connect to Ren'Py DAP server on port ${debugPort}. Ensure config.developer is True.${suffix}`
                );
            }

            logMessage(vscode.LogLevel.Info, `Connected to Ren'Py DAP server on port ${debugPort}`);
            return new vscode.DebugAdapterServer(debugPort, "127.0.0.1");
        } else {
            throw new Error(`Unknown debug request type: ${config.request}. Use 'launch' or 'attach'.`);
        }
    }

    /** Ends a game whose debug server leaves it running. */
    createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
        return {
            onWillReceiveMessage: ({ command, arguments: args }: DebugProtocol.Request) => {
                if (command === "terminate" || (command === "disconnect" && args?.terminateDebuggee !== false)) {
                    const game = this.games.get(session.id);
                    if (!game) return;
                    const existing = this.killTimers.get(session.id);
                    if (existing) clearTimeout(existing);
                    const timer = setTimeout(() => {
                        this.killTimers.delete(session.id);
                        game.kill("SIGKILL");
                    }, QUIT_DELAY);
                    this.killTimers.set(session.id, timer);
                }
            },
        };
    }

    private spawnRenpy(rpyPath: string, config: RenpyLaunchConfig, folder?: vscode.WorkspaceFolder): cp.ChildProcessWithoutNullStreams {
        const workFolder = folder?.uri.fsPath || getWorkspaceFolder();
        if (!workFolder) {
            throw new Error("Open a Ren'Py workspace folder before running Ren'Py.");
        }

        const args: string[] = [workFolder];
        args.push(config.command || "run");

        if (config.debugServer) {
            args.push("--debug-server");
            args.push("--debug-port", String(config.debugPort || 5678));
            if (config.waitForClient) {
                args.push("--debug-wait");
            }
        }

        if (config.args && config.args.length > 0) {
            args.push(...config.args);
        }

        logMessage(vscode.LogLevel.Info, `Spawning: ${rpyPath} ${args.join(" ")}`);

        return cp.spawn(rpyPath, args, {
            cwd: renpySpawnCwd(rpyPath),
            env: { ...process.env },
        });
    }

    private async waitForDapServer(
        host: string,
        port: number,
        timeoutMs: number,
        isExited: () => boolean,
        exitListeners: Set<() => void>
    ): Promise<boolean> {
        const startTime = Date.now();
        const retryInterval = 500;

        while (Date.now() - startTime < timeoutMs) {
            if (isExited()) return false;
            const connected = await this.tryConnect(host, port);
            if (connected) {
                return true;
            }
            if (isExited()) return false;
            await this.sleepOrExit(retryInterval, isExited, exitListeners);
        }

        return false;
    }

    private sleepOrExit(ms: number, isExited: () => boolean, exitListeners: Set<() => void>): Promise<void> {
        if (isExited()) return Promise.resolve();
        return new Promise((resolve) => {
            const onExit = () => {
                clearTimeout(timer);
                exitListeners.delete(onExit);
                resolve();
            };
            const timer = setTimeout(() => {
                exitListeners.delete(onExit);
                resolve();
            }, ms);
            exitListeners.add(onExit);
        });
    }

    private tryConnect(host: string, port: number): Promise<boolean> {
        return new Promise((resolve) => {
            const socket = new net.Socket();

            socket.setTimeout(1000);

            socket.on("connect", () => {
                socket.end();
                resolve(true);
            });

            socket.on("error", () => {
                socket.destroy();
                resolve(false);
            });

            socket.on("timeout", () => {
                socket.destroy();
                resolve(false);
            });

            socket.connect(port, host);
        });
    }

    dispose(): void {
        this.killTimers.forEach((timer) => clearTimeout(timer));
        this.killTimers.clear();
        this.games.forEach((game) => game.kill("SIGKILL"));
        this.games.clear();
    }
}

export class RenpyConfigurationProvider implements vscode.DebugConfigurationProvider {
    resolveDebugConfiguration(
        folder: vscode.WorkspaceFolder | undefined,
        config: vscode.DebugConfiguration
    ): vscode.ProviderResult<vscode.DebugConfiguration> {
        if (!config.type && !config.request && !config.name) {
            const editor = vscode.window.activeTextEditor;
            if (editor && isRenpyDocument(editor.document)) {
                config.type = "renpy";
                config.request = "launch";
                config.name = "Ren'Py: Launch";
            }
        }

        if (config.request === "launch") {
            const executable = Configuration.getRenpyExecutablePath();
            const command = config.command || "run";
            const isWanted = config.debugServer !== false;
            config.debugServer = isWanted && command === "run" && supportsDebugServer(executable);
            if (isWanted && command === "run" && !config.debugServer && isValidExecutable(executable) && vscode.debug.breakpoints.length) {
                logToast(vscode.LogLevel.Info, "This Ren'Py SDK has no debug server. The game runs without breakpoints.");
            }
            config.debugPort = config.debugPort || 5678;
            config.command = command;
        }

        if (config.request === "attach") {
            config.host = config.host || "127.0.0.1";
            config.port = config.port || 5678;
        }

        return config;
    }

    provideDebugConfigurations(): vscode.DebugConfiguration[] {
        const launch = { type: "renpy", request: "launch", name: "Ren'Py: Launch", command: "run" };
        const attach = { type: "renpy", request: "attach", name: "Ren'Py: Attach", host: "127.0.0.1", port: 5678 };
        return supportsDebugServer(Configuration.getRenpyExecutablePath()) ? [launch, attach] : [launch];
    }
}
