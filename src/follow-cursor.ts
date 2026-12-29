import {
    commands,
    debug,
    DebugSession,
    Disposable,
    ExtensionContext,
    Position,
    Range,
    StatusBarAlignment,
    TextEditor,
    TextEditorRevealType,
    ThemeColor,
    window,
    workspace,
} from "vscode";

import { errorMessage } from "src/utilities/format";

import { resolveDebugFileUri } from "./debugger-views/tree-utils";
import { isDebuggable } from "./debugger";

const TOGGLE_CURSOR_COMMAND = "renpy.debug.toggleFollowCursor";
const TOGGLE_GAME_COMMAND = "renpy.debug.toggleFollowGame";
const PICK_MODE_COMMAND = "renpy.debug.pickFollowMode";

// Delay before treating a clean document change as external.
const EDIT_DELAY = 50;
// Delay and cap when retrying a follow interrupted by a full script reload.
const RELOAD_RETRY_DELAY = 250;
const MAX_RELOAD_RETRIES = 20;

/** The custom DAP request that shows a line in the game. */
export const FOLLOW_REQUEST = "followLine";

/** The custom DAP event emitted when the game moves to a line. */
export const LOCATION_EVENT = "renpyLocation";

export type FollowMode = "off" | "cursor" | "game";

interface CursorPosition {
    file: string;
    line: number;
}

interface LocationPayload {
    file?: unknown;
    line?: unknown;
}

/** Keeps the running game and the editor cursor in sync in either direction. */
export class CursorFollower implements Disposable {
    private mode: FollowMode = "off";
    private sending = false;
    private disposed = false;
    private gameSeq = 0;
    private position: CursorPosition | null = null;
    private gamePosition: CursorPosition | null = null;
    private unsent: CursorPosition | null = null;
    private problem: string | null = null;
    private edited: NodeJS.Timeout | null = null;
    private retryTimer: NodeJS.Timeout | null = null;
    private reloadRetries = 0;
    private readonly status = window.createStatusBarItem("renpy-follow-cursor", StatusBarAlignment.Left);
    private readonly gameLineDecoration = window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: new ThemeColor("editor.focusedStackFrameHighlightBackground"),
    });
    private readonly listeners: Disposable[];

    constructor(private readonly getSession: () => DebugSession | undefined = () => debug.activeDebugSession) {
        this.status.name = "Ren'Py Follow Mode";
        this.status.command = PICK_MODE_COMMAND;
        this.listeners = [
            window.onDidChangeTextEditorSelection(({ textEditor }) => this.follow(textEditor)),
            window.onDidChangeActiveTextEditor((editor) => this.follow(editor)),
            workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
                if (contentChanges.length && !document.isDirty && document === window.activeTextEditor?.document) this.waitForEdit();
            }),
            workspace.onDidSaveTextDocument((document) => {
                if (document === window.activeTextEditor?.document) this.followAgain();
            }),
            workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration("renpy.debug.previewVariables") && this.mode === "cursor") {
                    this.followAgain();
                }
            }),
            debug.onDidStartDebugSession(() => this.onSessionChange()),
            debug.onDidTerminateDebugSession(() => this.onSessionChange()),
            debug.onDidChangeActiveDebugSession(() => this.onSessionChange()),
            debug.onDidReceiveDebugSessionCustomEvent((event) => {
                if (event.event === LOCATION_EVENT && this.mode === "game" && event.session === this.getSession()) {
                    void this.handleGameLocation(event.body as LocationPayload);
                }
            }),
        ];
        this.reset();
    }

    get statusText(): string {
        return this.status.text;
    }

    get followMode(): FollowMode {
        return this.mode;
    }

    toggle(): void {
        this.setMode(this.mode === "cursor" ? "off" : "cursor");
    }

    toggleGame(): void {
        this.setMode(this.mode === "game" ? "off" : "game");
    }

    setMode(mode: FollowMode): void {
        const wasGame = this.mode === "game";
        this.mode = mode;
        this.reset();
        if (wasGame && mode !== "game") this.clearGameHighlight();
        if (mode === "cursor") this.follow(window.activeTextEditor);
        else if (mode === "game") void this.syncFromGame();
    }

    async pickMode(): Promise<void> {
        const items: { label: string; description: string; detail: string; mode: FollowMode }[] = [
            {
                label: "$(eye) Follow Cursor (Editor -> Game)",
                description: this.mode === "cursor" ? "(Active)" : "",
                detail: "Keep the running game at the line your cursor is on",
                mode: "cursor",
            },
            {
                label: "$(compass) Follow Game (Game -> Cursor)",
                description: this.mode === "game" ? "(Active)" : "",
                detail: "Move the editor cursor to the line the game is showing",
                mode: "game",
            },
            {
                label: "$(eye-closed) Off",
                description: this.mode === "off" ? "(Active)" : "",
                detail: "Do not sync the editor and game automatically",
                mode: "off",
            },
        ];
        const picked = await window.showQuickPick(items, { placeHolder: "Choose how Ren'Py and VS Code follow each other" });
        if (picked) this.setMode(picked.mode);
    }

    async syncFromGame(): Promise<void> {
        const session = this.getSession();
        if (this.mode !== "game" || !isDebuggable(session)) return;
        try {
            const state = (await session.customRequest("getSceneState")) as { currentFile?: unknown; currentLine?: unknown } | undefined;
            if (this.disposed || this.mode !== "game") return;
            if (state && typeof state.currentFile === "string" && typeof state.currentLine === "number" && state.currentLine > 0) {
                await this.handleGameLocation({ file: state.currentFile, line: state.currentLine });
            }
        } catch (error) {
            if (this.disposed || this.mode !== "game") return;
            this.problem = errorMessage(error);
            this.updateStatus();
        }
    }

    async handleGameLocation(body: LocationPayload | undefined): Promise<void> {
        if (this.disposed || this.mode !== "game" || !isDebuggable(this.getSession())) return;
        if (!body || typeof body.file !== "string" || typeof body.line !== "number" || body.line <= 0) return;

        const uri = resolveDebugFileUri(body.file);
        if (!uri) return;

        const next: CursorPosition = { file: uri.fsPath, line: Math.trunc(body.line) };
        if (next.file === this.gamePosition?.file && next.line === this.gamePosition.line) return;

        const seq = ++this.gameSeq;
        this.gamePosition = next;
        try {
            const document = await workspace.openTextDocument(uri);
            if (seq !== this.gameSeq || this.disposed || this.mode !== "game") return;
            const lineIndex = Math.min(Math.max(0, next.line - 1), Math.max(0, document.lineCount - 1));
            const position = new Position(lineIndex, 0);
            const range = new Range(position, position);
            const editor = await window.showTextDocument(document, {
                preview: true,
                preserveFocus: true,
                selection: range,
            });
            if (seq !== this.gameSeq || this.disposed || this.mode !== "game") return;
            editor.revealRange(range, TextEditorRevealType.InCenterIfOutsideViewport);
            this.applyGameHighlight(editor, range);
            this.problem = null;
        } catch (error) {
            if (this.disposed || seq !== this.gameSeq) return;
            this.problem = errorMessage(error);
        }
        if (this.disposed || seq !== this.gameSeq) return;
        this.updateStatus();
    }

    dispose(): void {
        this.disposed = true;
        this.mode = "off";
        this.gameSeq++;
        if (this.edited) clearTimeout(this.edited);
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.reloadRetries = 0;
        this.position = null;
        this.gamePosition = null;
        this.unsent = null;
        this.clearGameHighlight();
        this.gameLineDecoration.dispose();
        this.listeners.forEach((listener) => listener.dispose());
        this.status.dispose();
    }

    private applyGameHighlight(target: TextEditor, range: Range): void {
        for (const editor of window.visibleTextEditors) {
            editor.setDecorations(this.gameLineDecoration, editor === target ? [range] : []);
        }
    }

    private clearGameHighlight(): void {
        for (const editor of window.visibleTextEditors) {
            editor.setDecorations(this.gameLineDecoration, []);
        }
    }

    private onSessionChange(): void {
        this.reset();
        if (!isDebuggable(this.getSession())) return;
        if (this.mode === "cursor") this.follow(window.activeTextEditor);
        else if (this.mode === "game") void this.syncFromGame();
    }

    private reset(): void {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.reloadRetries = 0;
        this.position = null;
        this.gamePosition = null;
        this.unsent = null;
        this.problem = null;
        if (!isDebuggable(this.getSession()) || this.mode !== "game") this.clearGameHighlight();
        this.updateStatus();
    }

    private waitForEdit(): void {
        if (this.edited) clearTimeout(this.edited);
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.reloadRetries = 0;
        this.edited = setTimeout(() => this.followAgain(), EDIT_DELAY);
    }

    // Re-sends the current line after the script changes on disk.
    private followAgain(): void {
        if (this.edited) clearTimeout(this.edited);
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.reloadRetries = 0;
        this.edited = null;
        this.position = null;
        this.follow(window.activeTextEditor);
    }

    private follow(editor: TextEditor | undefined): void {
        if (this.mode !== "cursor" || this.edited || !editor || editor !== window.activeTextEditor || !isDebuggable(this.getSession())) return;

        // The game counts lines in the saved script.
        const { document } = editor;
        if (document.languageId !== "renpy" || document.uri.scheme !== "file" || document.isDirty) return;

        const position = { file: document.uri.fsPath, line: editor.selection.active.line + 1 };
        if (position.file === this.position?.file && position.line === this.position.line) return;

        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.reloadRetries = 0;
        this.position = position;
        this.unsent = position;
        void this.send();
    }

    // Serializes follow requests, coalescing intermediate cursor moves.
    private async send(): Promise<void> {
        if (this.sending) return;
        this.sending = true;
        try {
            while (this.unsent) {
                if (this.disposed) break;
                const session = this.getSession();
                if (!isDebuggable(session)) break;
                const position = this.unsent;
                this.unsent = null;
                let problem: string | null = null;
                let shouldRetry = false;
                const previewVariables = workspace.getConfiguration("renpy.debug").get<Record<string, unknown>>("previewVariables", {});
                const hasVariables = previewVariables && typeof previewVariables === "object" && Object.keys(previewVariables).length > 0;
                const payload = hasVariables ? { ...position, variables: previewVariables } : position;
                try {
                    await session.customRequest(FOLLOW_REQUEST, payload);
                    this.reloadRetries = 0;
                } catch (error) {
                    const message = errorMessage(error);
                    if (/\breloaded\b/i.test(message) && this.reloadRetries < MAX_RELOAD_RETRIES) {
                        shouldRetry = true;
                    } else {
                        problem = message;
                    }
                }
                if (shouldRetry && !this.disposed && this.mode === "cursor" && !this.unsent && this.position === position) {
                    this.reloadRetries++;
                    if (this.retryTimer) clearTimeout(this.retryTimer);
                    this.retryTimer = setTimeout(() => {
                        this.retryTimer = null;
                        if (this.disposed || this.mode !== "cursor" || this.position !== position) return;
                        this.unsent = position;
                        void this.send();
                    }, RELOAD_RETRY_DELAY);
                }
                if (this.position && !this.disposed) {
                    this.problem = problem;
                    this.updateStatus();
                }
            }
        } finally {
            this.sending = false;
        }
    }

    private updateStatus(): void {
        if (this.disposed) return;
        if (!isDebuggable(this.getSession())) {
            this.status.hide();
            return;
        }

        if (this.mode === "off") {
            this.status.text = "$(eye-closed) Follow";
            this.status.tooltip = "Choose whether the game follows the cursor or the cursor follows the game";
        } else if (this.mode === "cursor") {
            if (this.problem) {
                this.status.text = "$(warning) Follow Cursor";
                this.status.tooltip = this.problem;
            } else {
                this.status.text = "$(eye) Follow: Cursor -> Game";
                this.status.tooltip = "The game shows the line the cursor is on. Click to change mode.";
            }
        } else if (this.problem) {
            this.status.text = "$(warning) Follow Game";
            this.status.tooltip = this.problem;
        } else {
            this.status.text = "$(compass) Follow: Game -> Cursor";
            this.status.tooltip = "The editor cursor follows the running game. Click to change mode.";
        }
        this.status.show();
    }
}

export function registerCursorFollower(context: ExtensionContext): void {
    const follower = new CursorFollower();
    context.subscriptions.push(
        follower,
        commands.registerCommand(TOGGLE_CURSOR_COMMAND, () => follower.toggle()),
        commands.registerCommand(TOGGLE_GAME_COMMAND, () => follower.toggleGame()),
        commands.registerCommand(PICK_MODE_COMMAND, () => void follower.pickMode())
    );
}
