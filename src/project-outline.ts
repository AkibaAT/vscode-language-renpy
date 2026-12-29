import { basename } from "node:path";

import {
    commands,
    Disposable,
    Event,
    EventEmitter,
    ExtensionContext,
    ThemeIcon,
    TreeDataProvider,
    TreeItem,
    TreeItemCollapsibleState,
    Uri,
    window,
    workspace,
} from "vscode";
import { State } from "vscode-languageclient/node";

import { openFileAtLine } from "src/utilities/editor";
import { isRenpyDocument } from "src/utilities/vscode-workspace";

import { ProjectSymbol, requests } from "./server/requests";
import { onLspStateChange, requestFromProject } from "./lsp-client";

interface CategoryDescriptor {
    kind: string;
    label: string;
    groupIcon: string;
    symbolIcon: string;
}

const CATEGORIES: CategoryDescriptor[] = [
    { kind: "label", label: "Labels", groupIcon: "list-tree", symbolIcon: "symbol-method" },
    { kind: "screen", label: "Screens", groupIcon: "layout", symbolIcon: "symbol-class" },
    { kind: "transform", label: "Transforms", groupIcon: "symbol-struct", symbolIcon: "symbol-struct" },
    { kind: "image", label: "Images", groupIcon: "file-media", symbolIcon: "symbol-enum" },
    { kind: "character", label: "Characters", groupIcon: "person", symbolIcon: "symbol-field" },
    { kind: "variable", label: "Variables", groupIcon: "symbol-variable", symbolIcon: "symbol-variable" },
    { kind: "function", label: "Functions", groupIcon: "symbol-function", symbolIcon: "symbol-function" },
    { kind: "class", label: "Classes", groupIcon: "symbol-class", symbolIcon: "symbol-class" },
    { kind: "style", label: "Styles", groupIcon: "symbol-color", symbolIcon: "symbol-property" },
];

const CATEGORY_BY_KIND = new Map(CATEGORIES.map((category) => [category.kind, category]));
const CATEGORY_BY_LABEL = new Map(CATEGORIES.map((category) => [category.label, category]));

class SymbolTreeItem extends TreeItem {
    constructor(
        public readonly symbolName: string,
        public readonly category: string,
        public readonly uri: string,
        public readonly line: number,
        collapsibleState: TreeItemCollapsibleState,
        id: string
    ) {
        super(symbolName, collapsibleState);
        this.id = id;
        this.tooltip = `${category}: ${symbolName}`;
        this.description = `${basename(Uri.parse(uri).fsPath)}:${line + 1}`;
        this.iconPath = new ThemeIcon(CATEGORY_BY_KIND.get(category)?.symbolIcon ?? "symbol-misc");
        this.command = {
            command: "renpy.projectOutline.openSymbol",
            title: "Open Symbol",
            arguments: [uri, line],
        };
    }
}

class CategoryTreeItem extends TreeItem {
    constructor(
        public readonly category: string,
        public readonly count: number,
        public readonly children: SymbolTreeItem[]
    ) {
        super(category, category === "Labels" && count > 0 ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.Collapsed);
        this.id = `renpyProjectOutline:category:${category}`;
        this.description = `${count}`;
        this.iconPath = new ThemeIcon(CATEGORY_BY_LABEL.get(category)?.groupIcon ?? "folder");
    }
}

class RenpyProjectOutlineProvider implements TreeDataProvider<TreeItem>, Disposable {
    private readonly _onDidChangeTreeData = new EventEmitter<TreeItem | undefined | null | void>();
    readonly onDidChangeTreeData: Event<TreeItem | undefined | null | void> = this._onDidChangeTreeData.event;

    private symbols: ProjectSymbol[] = [];

    dispose(): void {
        this._onDidChangeTreeData.dispose();
    }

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
        this.symbols = (await requestFromProject<ProjectSymbol[]>(requests.symbols).catch(() => null)) ?? [];
    }

    private buildCategories(): TreeItem[] {
        const grouped: Record<string, SymbolTreeItem[]> = {};
        const usedIds = new Set<string>();

        for (const sym of this.symbols) {
            const category = CATEGORY_BY_KIND.get(sym.kind)?.label ?? "Other";
            if (!grouped[category]) {
                grouped[category] = [];
            }
            const uri = Uri.file(sym.path).toString();
            const baseId = `renpyProjectOutline:symbol:${sym.kind}:${uri}:${sym.start.line}:${sym.name}`;
            let id = baseId;
            let suffix = 1;
            while (usedIds.has(id)) id = `${baseId}#${suffix++}`;
            usedIds.add(id);
            grouped[category].push(new SymbolTreeItem(sym.name, sym.kind, uri, sym.start.line, TreeItemCollapsibleState.None, id));
        }

        const order = [...CATEGORIES.map((category) => category.label), "Other"];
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

    context.subscriptions.push(provider, treeView);

    const syncHasProject = async () => {
        if (workspace.textDocuments.some(isRenpyDocument)) {
            await commands.executeCommand("setContext", "renpy.hasProject", true);
            return;
        }
        const rpy = await workspace.findFiles("**/*.{rpy,rpym}", "**/old-game/**", 1);
        const hasProject = rpy.length > 0 || (await workspace.findFiles("**/*_ren.py", "**/old-game/**", 1)).length > 0;
        await commands.executeCommand("setContext", "renpy.hasProject", hasProject);
    };
    void syncHasProject();

    context.subscriptions.push(
        commands.registerCommand("renpy.projectOutline.refresh", () => {
            provider.refresh();
        }),
        onLspStateChange((state) => {
            if (state === State.Running) provider.refresh();
        }),
        workspace.onDidOpenTextDocument((document) => {
            if (isRenpyDocument(document)) void commands.executeCommand("setContext", "renpy.hasProject", true);
        }),
        workspace.onDidChangeWorkspaceFolders(() => {
            void syncHasProject();
        }),
        workspace.onDidSaveTextDocument((document) => {
            if (isRenpyDocument(document)) provider.refresh();
        })
    );

    context.subscriptions.push(
        commands.registerCommand("renpy.projectOutline.openSymbol", async (uri: string, line: number) => {
            await openFileAtLine(Uri.parse(uri), line, { preview: true });
        })
    );
}
