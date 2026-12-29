import * as path from "node:path";

import { env, ExtensionContext, Uri, ViewColumn, window, workspace } from "vscode";

import { DialogueEntry, formatTranslationStubs, TranslationReport } from "src/utilities/translation-stubs";
import { isRenpyDocument } from "src/utilities/vscode-workspace";

import type { TranslationLanguageViewItem, TranslationPageMessage, TranslationStateMessage } from "./webview/translation-messages";
import { isWebviewMessage, ManagedWebviewPanel } from "./webview-page";

/** Shows translation coverage per language with jump-to-line and stub generation. */
export class TranslationView extends ManagedWebviewPanel {
    private report: TranslationReport | null = null;
    private refreshSeq = 0;
    private dirty = false;

    constructor(
        context: ExtensionContext,
        private readonly load: () => Promise<TranslationReport | null>,
        private readonly openLocation: (uri: Uri, line: number) => Promise<void>
    ) {
        super(context);
        this.disposables.push(
            workspace.onDidSaveTextDocument((document) => {
                if (!isRenpyDocument(document) || !this.panel) return;
                if (this.panel.visible) void this.refresh();
                else this.dirty = true;
            })
        );
    }

    async show(): Promise<void> {
        this.openOrRevealPanel({
            viewType: "renpyTranslations",
            title: "Translation Coverage",
            page: {
                title: "Translation Coverage",
                style: ["panel-base.css", "translations.css"],
                script: "translations.js",
            },
            onMessage: (message) => this.handleMessage(message),
            onBecameVisible: () => {
                if (!this.dirty) return;
                this.dirty = false;
                void this.refresh();
            },
        });
        await this.refresh();
    }

    private async refresh(): Promise<void> {
        this.dirty = false;
        const seq = ++this.refreshSeq;
        await this.postState(true);
        const report = await this.load();
        if (seq !== this.refreshSeq) return;
        this.report = report;
        await this.postState(false);
    }

    private async postState(loading: boolean): Promise<void> {
        const panel = this.panel;
        if (!panel) return;
        const report = this.report;
        const total = report?.total ?? 0;
        const languages: TranslationLanguageViewItem[] = (report?.languages ?? []).map(({ language, translated, missing }) => ({
            language,
            translated,
            total,
            percentage: total > 0 ? Math.floor((translated / total) * 100) : 0,
            missing: missing.flatMap((id) => {
                const entry = report?.entries[id];
                if (!entry) return [];
                return [
                    {
                        id: entry.id,
                        path: entry.path,
                        displayPath: workspace.asRelativePath(entry.path, false),
                        line: entry.line,
                        who: entry.who,
                        text: entry.text,
                    },
                ];
            }),
        }));
        const message: TranslationStateMessage = { type: "state", total, languages, loading };
        await panel.webview.postMessage(message);
    }

    private async handleMessage(raw: unknown): Promise<void> {
        if (!isWebviewMessage(raw)) return;
        const message = raw as TranslationPageMessage;
        switch (message.type) {
            case "ready":
                await this.postState(this.report === null);
                return;
            case "refresh":
                await this.refresh();
                return;
            case "openLocation": {
                if (typeof message.path !== "string" || typeof message.line !== "number" || !Number.isFinite(message.line)) return;
                const resolved = path.resolve(message.path);
                const allowed = Object.values(this.report?.entries ?? {}).some((entry) => path.resolve(entry.path) === resolved);
                if (allowed) {
                    await this.openLocation(Uri.file(message.path), message.line);
                }
                return;
            }
            case "copyStubs":
                if (typeof message.language === "string" && Array.isArray(message.ids) && message.ids.every((id) => typeof id === "string")) {
                    await this.copyStubs(message.language, message.ids);
                }
                return;
            case "openStubs":
                if (typeof message.language === "string" && Array.isArray(message.ids) && message.ids.every((id) => typeof id === "string")) {
                    await this.openStubs(message.language, message.ids);
                }
                return;
        }
    }

    private selectedEntries(language: string, ids: string[]): DialogueEntry[] {
        const report = this.report;
        if (!report) return [];
        const lang = report.languages.find((item) => item.language === language);
        if (!lang) return [];
        const allowed = new Set(lang.missing);
        return ids.flatMap((id) => {
            if (!allowed.has(id)) return [];
            const entry = report.entries[id];
            return entry ? [entry] : [];
        });
    }

    private async copyStubs(language: string, ids: string[]): Promise<void> {
        const entries = this.selectedEntries(language, ids);
        if (entries.length === 0) return;
        const content = formatTranslationStubs(language, entries, (filePath) => workspace.asRelativePath(filePath, false));
        await env.clipboard.writeText(content);
        const label = entries.length === 1 ? "1 translation stub" : `${entries.length} translation stubs`;
        void window.showInformationMessage(`Copied ${label} for "${language}" to clipboard.`);
    }

    private async openStubs(language: string, ids: string[]): Promise<void> {
        const entries = this.selectedEntries(language, ids);
        if (entries.length === 0) return;
        const content = formatTranslationStubs(language, entries, (filePath) => workspace.asRelativePath(filePath, false));
        const document = await workspace.openTextDocument({ language: "renpy", content });
        await window.showTextDocument(document, { viewColumn: ViewColumn.Beside });
    }
}
