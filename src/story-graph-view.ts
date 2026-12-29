import * as path from "node:path";

import { debug, ExtensionContext, Uri, ViewColumn, WebviewPanel, window, workspace } from "vscode";

import { isRenpyDocument } from "src/utilities/vscode-workspace";

import { resolveDebugFileUri } from "./debugger-views/tree-utils";
import type { StoryGraph } from "./server/requests";
import type { GraphMessage, PageMessage, ScriptPoint } from "./webview/messages";
import { isDebuggable } from "./debugger";
import { LOCATION_EVENT } from "./follow-cursor";
import { isWebviewMessage, ManagedWebviewPanel } from "./webview-page";

function resolveLiveFile(file: string): string {
    return resolveDebugFileUri(file)?.fsPath ?? file;
}

/** Webview panel displaying label and choice control flow. */
export class StoryGraphView extends ManagedWebviewPanel {
    private live: ScriptPoint | null = null;
    private pendingPoint: ScriptPoint | null = null;
    private allowedFiles = new Set<string>();
    private dirty = false;

    constructor(
        context: ExtensionContext,
        private readonly load: () => Promise<StoryGraph>,
        private readonly open: (uri: Uri, line: number, column: ViewColumn, newTab: boolean) => Promise<void>
    ) {
        super(context);
        this.disposables.push(
            workspace.onDidSaveTextDocument((document) => {
                if (!isRenpyDocument(document) || !this.panel) return;
                if (this.panel.visible) void this.update();
                else this.dirty = true;
            }),
            debug.onDidReceiveDebugSessionCustomEvent((event) => {
                if (!this.panel || event.event !== LOCATION_EVENT || !isDebuggable(event.session)) return;
                const body = event.body as { file?: unknown; line?: unknown } | undefined;
                if (typeof body?.file !== "string" || typeof body?.line !== "number" || body.line <= 0) return;
                this.live = { file: resolveLiveFile(body.file), line: Math.trunc(body.line) - 1 };
                void this.postLive();
            }),
            debug.onDidChangeActiveDebugSession((session) => {
                if (!isDebuggable(session)) {
                    this.live = null;
                    void this.postLive();
                } else if (this.panel) {
                    void this.syncLive().then(() => this.postLive());
                }
            })
        );
    }

    async show(): Promise<void> {
        const editor = window.activeTextEditor;
        const isScript = Boolean(editor && isRenpyDocument(editor.document));
        this.pendingPoint = isScript && editor ? { file: editor.document.uri.fsPath, line: editor.selection.active.line } : null;
        const created = this.openOrRevealPanel({
            viewType: "renpyDialogueGraph",
            title: "Dialogue Graph",
            page: {
                title: "Dialogue Graph",
                style: "story-graph.css",
                script: "story-graph.js",
                body: `<div id="viewport"><div id="canvas"></div></div>
<div id="summary"></div>
<input id="search" list="names" placeholder="Find a label" aria-label="Find a label">
<datalist id="names"></datalist>
<div id="controls">
<button id="zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
<span id="zoom-level"></span>
<button id="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
<button id="fit" title="Show the whole graph">Fit</button>
<button id="new-tab" aria-pressed="false" title="Open each clicked node in its own tab (or Ctrl/Cmd+Click)">New tab</button>
</div>`,
            },
            onMessage: (raw, panel) => this.handleMessage(raw, panel),
            onBecameVisible: () => {
                if (!this.dirty) return;
                this.dirty = false;
                void this.update();
            },
            onDispose: () => {
                this.live = null;
            },
        });
        if (!created) await this.update(this.pendingPoint);
    }

    private handleMessage(raw: unknown, panel: WebviewPanel): Promise<void> | undefined {
        if (!isWebviewMessage(raw)) return undefined;
        const message = raw as Partial<PageMessage>;
        if (message.type === "ready") return this.update(this.pendingPoint);
        if (message.type !== "open" || typeof message.file !== "string" || typeof message.line !== "number" || !Number.isFinite(message.line)) {
            return undefined;
        }
        if (!this.allowedFiles.has(path.resolve(message.file))) return undefined;
        const column = panel.viewColumn && panel.viewColumn !== ViewColumn.One ? ViewColumn.One : ViewColumn.Beside;
        return this.open(Uri.file(message.file), message.line, column, Boolean(message.newTab));
    }

    private async syncLive(): Promise<void> {
        const session = debug.activeDebugSession;
        if (!isDebuggable(session)) {
            this.live = null;
            return;
        }
        try {
            const state = (await session.customRequest("getSceneState")) as Record<string, unknown> | undefined;
            const file = state?.["currentFile"];
            const line = state?.["currentLine"];
            if (typeof file === "string" && typeof line === "number" && line > 0) {
                this.live = { file: resolveLiveFile(file), line: Math.trunc(line) - 1 };
            }
        } catch {
            // Keep existing live point if the session cannot answer yet.
        }
    }

    private async postLive(): Promise<void> {
        if (!this.panel) return;
        const message: GraphMessage = { type: "live", at: this.live };
        await this.panel.webview.postMessage(message);
    }

    private async update(at: ScriptPoint | null = null): Promise<void> {
        this.dirty = false;
        if (this.live === null && isDebuggable(debug.activeDebugSession)) await this.syncLive();
        const graph = await this.load();
        this.allowedFiles = new Set(graph.nodes.filter((node) => node.file).map((node) => path.resolve(node.file)));
        const message: GraphMessage = { type: "graph", graph, at, live: this.live };
        await this.panel?.webview.postMessage(message);
    }
}
