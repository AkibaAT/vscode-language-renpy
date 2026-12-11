import * as fs from "fs";
import * as path from "path";
import {
    commands,
    Event,
    EventEmitter,
    ExtensionContext,
    Position,
    Range,
    Selection,
    TextEditorRevealType,
    ThemeIcon,
    TreeDataProvider,
    TreeItem,
    TreeItemCollapsibleState,
    Uri,
    window,
    workspace,
} from "vscode";

import { detectSdkPath, getLspClient } from "./lsp-client";

interface SymbolInfo {
    name: string;
    kind: string;
    file: string;
    line: number;
}

class SymbolTreeItem extends TreeItem {
    constructor(
        public readonly symbolName: string,
        public readonly category: string,
        public readonly uri: string,
        public readonly line: number,
        collapsibleState: TreeItemCollapsibleState
    ) {
        super(symbolName, collapsibleState);
        this.tooltip = `${category}: ${symbolName}`;
        this.description = `${uri.split("/").pop()}:${line + 1}`;
        this.iconPath = new ThemeIcon(SymbolTreeItem.iconForCategory(category));
        this.command = {
            command: "renpy.projectOutline.openSymbol",
            title: "Open Symbol",
            arguments: [uri, line],
        };
    }

    private static iconForCategory(category: string): string {
        switch (category) {
            case "label":
                return "symbol-method";
            case "screen":
                return "symbol-class";
            case "transform":
                return "symbol-struct";
            case "image":
                return "symbol-enum";
            case "define":
            case "default":
                return "symbol-variable";
            case "character":
                return "symbol-field";
            case "style":
                return "symbol-property";
            default:
                return "symbol-misc";
        }
    }
}

class CategoryTreeItem extends TreeItem {
    constructor(
        public readonly category: string,
        public readonly count: number,
        public readonly children: SymbolTreeItem[]
    ) {
        super(category, count > 0 ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.None);
        this.description = `${count}`;
        this.iconPath = new ThemeIcon(CategoryTreeItem.iconForCategory(category));
    }

    private static iconForCategory(category: string): string {
        switch (category) {
            case "Labels":
                return "list-tree";
            case "Screens":
                return "layout";
            case "Transforms":
                return "symbol-struct";
            case "Images":
                return "file-media";
            case "Characters":
                return "person";
            case "Variables":
                return "symbol-variable";
            case "Styles":
                return "symbol-color";
            default:
                return "folder";
        }
    }
}

export class RenpyProjectOutlineProvider implements TreeDataProvider<TreeItem> {
    private _onDidChangeTreeData: EventEmitter<TreeItem | undefined | null | void> = new EventEmitter<
        TreeItem | undefined | null | void
    >();
    readonly onDidChangeTreeData: Event<TreeItem | undefined | null | void> = this._onDidChangeTreeData.event;

    private symbols: SymbolInfo[] = [];

    refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    getTreeItem(element: TreeItem): TreeItem {
        return element;
    }

    async getChildren(element?: TreeItem): Promise<TreeItem[]> {
        if (!element) {
            await this.loadSymbols();
            return this.buildCategories();
        }

        if (element instanceof CategoryTreeItem) {
            return element.children;
        }

        return [];
    }

    private async loadSymbols(): Promise<void> {
        const client = getLspClient();
        if (!client) {
            this.symbols = [];
            return;
        }

        try {
            const items = await client.sendRequest("workspace/executeCommand", {
                command: "renpy.lsp.getSymbols",
                arguments: [],
            });
            if (items && Array.isArray(items)) {
                this.symbols = items as SymbolInfo[];
            }
        } catch {
            this.symbols = [];
        }
    }

    private buildCategories(): TreeItem[] {
        const categoryMap: Record<string, string> = {
            label: "Labels",
            screen: "Screens",
            transform: "Transforms",
            image: "Images",
            character: "Characters",
            define: "Variables",
            default: "Variables",
            style: "Styles",
        };

        const grouped: Record<string, SymbolTreeItem[]> = {};

        for (const sym of this.symbols) {
            const category = categoryMap[sym.kind] || "Other";
            if (!grouped[category]) {
                grouped[category] = [];
            }
            const uri = resolveSymbolUri(sym.file);
            if (!uri) continue;
            grouped[category].push(
                new SymbolTreeItem(sym.name, sym.kind, uri.toString(), Math.max(0, sym.line - 1), TreeItemCollapsibleState.None)
            );
        }

        const order = ["Labels", "Screens", "Transforms", "Images", "Characters", "Variables", "Styles", "Other"];
        const result: TreeItem[] = [];

        for (const cat of order) {
            const items = grouped[cat];
            if (items && items.length > 0) {
                items.sort((a, b) => a.symbolName.localeCompare(b.symbolName));
                result.push(new CategoryTreeItem(cat, items.length, items));
            }
        }

        return result;
    }
}

export function registerProjectOutline(context: ExtensionContext): void {
    const provider = new RenpyProjectOutlineProvider();

    const treeView = window.createTreeView("renpyProjectOutline", {
        treeDataProvider: provider,
        showCollapseAll: true,
    });

    context.subscriptions.push(treeView);

    context.subscriptions.push(
        commands.registerCommand("renpy.projectOutline.refresh", () => {
            provider.refresh();
        })
    );

    context.subscriptions.push(
        commands.registerCommand("renpy.projectOutline.openSymbol", async (uri: string, line: number) => {
            const doc = await workspace.openTextDocument(Uri.parse(uri));
            const editor = await window.showTextDocument(doc);
            const pos = new Position(line, 0);
            editor.selection = new Selection(pos, pos);
            editor.revealRange(new Range(pos, pos), TextEditorRevealType.InCenter);
        })
    );
}

export function resolveSymbolUri(filename: string): Uri | undefined {
    if (path.isAbsolute(filename)) return Uri.file(filename);

    if (filename.startsWith("common/")) {
        const sdkPath = detectSdkPath();
        if (sdkPath) {
            return Uri.file(path.join(sdkPath, "renpy", "common", filename.slice("common/".length)));
        }
    }

    const folder = workspace.workspaceFolders?.[0];
    if (!folder) return undefined;

    const root = folder.uri.fsPath;
    const gameRoot = fs.existsSync(path.join(root, "game")) ? path.join(root, "game") : root;
    return Uri.file(path.join(gameRoot, filename));
}
