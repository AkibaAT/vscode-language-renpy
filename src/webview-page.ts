import { randomBytes } from "node:crypto";

import { Disposable, ExtensionContext, LogLevel, Uri, ViewColumn, Webview, WebviewPanel, window } from "vscode";

import { errorMessage, escapeHtml } from "src/utilities/format";

import { logMessage } from "./logger";

export interface WebviewPageOptions {
    title: string;
    style: string | string[];
    script: string;
    body?: string;
}

/** Checks that an incoming webview payload is an object with a string `type` discriminator. */
export function isWebviewMessage(raw: unknown): raw is { type: string } {
    return Boolean(raw && typeof raw === "object" && "type" in raw && typeof (raw as { type: unknown }).type === "string");
}

/** Builds the HTML shell and Content Security Policy for a bundled webview. */
export function webviewPage(webview: Webview, folder: Uri, options: WebviewPageOptions): string {
    const uri = (name: string) => webview.asWebviewUri(Uri.joinPath(folder, name)).toString();
    const styles = Array.isArray(options.style) ? options.style : [options.style];
    const styleLinks = styles.map((style) => `<link rel="stylesheet" href="${uri(style)}">`).join("\n");
    const nonce = randomBytes(16).toString("hex");
    const directives = ["default-src 'none'", `style-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`];
    const body = options.body ?? '<div id="app"></div>';
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${directives.join("; ")}">
${styleLinks}
<title>${escapeHtml(options.title)}</title>
</head>
<body>
${body}
<script nonce="${nonce}" src="${uri(options.script)}"></script>
</body>
</html>`;
}

export interface ManagedPanelOptions {
    viewType: string;
    title: string;
    page: WebviewPageOptions | ((webview: Webview) => WebviewPageOptions);
    onMessage: (message: unknown, panel: WebviewPanel) => unknown;
    onBecameVisible?: () => unknown;
    onDispose?: () => void;
}

/** Base class managing singleton creation, reveal, message wiring, and disposal for webview panels. */
export abstract class ManagedWebviewPanel implements Disposable {
    protected panel: WebviewPanel | null = null;
    protected readonly disposables: Disposable[] = [];
    private panelDisposables: Disposable[] = [];

    constructor(protected readonly context: ExtensionContext) {}

    /** Reveals the existing panel or creates a new one. Returns true when newly created. */
    protected openOrRevealPanel(options: ManagedPanelOptions): boolean {
        if (this.panel) {
            this.panel.reveal();
            return false;
        }
        const folder = Uri.joinPath(this.context.extensionUri, "dist", "webview");
        const panel = window.createWebviewPanel(options.viewType, options.title, ViewColumn.Active, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [folder],
        });
        this.panel = panel;
        this.panelDisposables = [
            panel.onDidDispose(() => {
                this.panelDisposables.forEach((d) => d.dispose());
                this.panelDisposables = [];
                this.panel = null;
                options.onDispose?.();
            }),
            panel.webview.onDidReceiveMessage((message: unknown) => {
                void Promise.resolve(options.onMessage(message, panel)).catch((error: unknown) => {
                    logMessage(LogLevel.Error, `[${options.viewType}] Webview message error: ${errorMessage(error)}`);
                });
            }),
            ...(options.onBecameVisible
                ? [
                      panel.onDidChangeViewState(({ webviewPanel }) => {
                          if (webviewPanel.visible) void options.onBecameVisible?.();
                      }),
                  ]
                : []),
        ];
        const page = typeof options.page === "function" ? options.page(panel.webview) : options.page;
        panel.webview.html = webviewPage(panel.webview, folder, page);
        return true;
    }

    dispose(): void {
        this.panelDisposables.forEach((d) => d.dispose());
        this.panelDisposables = [];
        this.disposables.splice(0).forEach((d) => d.dispose());
        const panel = this.panel;
        this.panel = null;
        panel?.dispose();
    }
}
