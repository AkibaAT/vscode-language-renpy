import { debug, DebugSession, LogLevel, ProviderResult, ThemeIcon, TreeItem, TreeItemCollapsibleState, window } from "vscode";

import { logMessage } from "../logger";

import { DebugEventSource, DebugTreeProvider, uniqueId } from "./tree-utils";

export interface CheckpointData {
    index: number;
    identifier: [number, number];
    isCheckpoint: boolean;
    isHardCheckpoint: boolean;
    isCurrent: boolean;
    filename: string | null;
    line: number;
    label: string | null;
    nodeType: string | null;
    statementText: string | null;
    variableChanges: { [store: string]: { [variable: string]: string } };
}

export class RollbackItem extends TreeItem {
    readonly itemType: "checkpoint" | "variable" | "info";
    readonly checkpoint: CheckpointData | undefined;
    readonly children: RollbackItem[] | undefined;
    readonly variableName: string | undefined;
    readonly storeName: string | undefined;

    constructor(
        label: string,
        collapsibleState: TreeItemCollapsibleState,
        itemType: "checkpoint" | "variable" | "info",
        options?: {
            id?: string | undefined;
            description?: string | undefined;
            checkpoint?: CheckpointData | undefined;
            children?: RollbackItem[] | undefined;
            variableName?: string | undefined;
            storeName?: string | undefined;
        }
    ) {
        super(label, collapsibleState);
        this.itemType = itemType;
        this.checkpoint = options?.checkpoint;
        this.children = options?.children;
        this.variableName = options?.variableName;
        this.storeName = options?.storeName;

        if (options?.id !== undefined) this.id = options.id;
        if (options?.description) this.description = options.description;

        switch (itemType) {
            case "checkpoint": {
                if (options?.checkpoint?.isCurrent) {
                    this.iconPath = new ThemeIcon("debug-stackframe");
                    this.contextValue = "checkpoint,current";
                } else if (options?.checkpoint?.isHardCheckpoint) {
                    this.iconPath = new ThemeIcon("circle-filled");
                    this.contextValue = "checkpoint,hard";
                } else {
                    this.iconPath = new ThemeIcon("circle-outline");
                    this.contextValue = "checkpoint";
                }

                if (options?.checkpoint?.filename && options.checkpoint.line > 0) {
                    this.command = {
                        command: "renpy.rollbackVisualizer.goToSource",
                        title: "Go to Source",
                        arguments: [options.checkpoint.filename, options.checkpoint.line],
                    };
                }

                this.tooltip = this.buildCheckpointTooltip(options?.checkpoint);
                break;
            }
            case "variable":
                this.iconPath = new ThemeIcon("symbol-variable");
                this.contextValue = options?.variableName ? "variable,trackable" : "variable";
                break;
            case "info":
                this.iconPath = new ThemeIcon("info");
                break;
        }
    }

    private buildCheckpointTooltip(checkpoint?: CheckpointData): string {
        if (!checkpoint) return "";

        const lines: string[] = [];
        if (checkpoint.statementText) lines.push(checkpoint.statementText);
        if (checkpoint.label) lines.push(`Label: ${checkpoint.label}`);
        if (checkpoint.filename && checkpoint.line) lines.push(`${checkpoint.filename}:${checkpoint.line}`);
        if (checkpoint.isHardCheckpoint) lines.push("Hard checkpoint (can rollback to)");
        if (checkpoint.isCurrent) lines.push("Current position");

        const varChangeCount = Object.values(checkpoint.variableChanges ?? {}).reduce((sum, store) => sum + Object.keys(store ?? {}).length, 0);
        if (varChangeCount > 0) lines.push(`${varChangeCount} variable change(s)`);

        return lines.join("\n");
    }
}

export class RollbackVisualizerProvider extends DebugTreeProvider<RollbackItem> {
    private checkpoints: CheckpointData[] = [];
    private showAllEntries = false;
    private refreshTimer: NodeJS.Timeout | null = null;
    private disposed = false;

    constructor(
        getActiveSession: () => DebugSession | undefined = () => debug.activeDebugSession,
        events: Pick<DebugEventSource, "onDidStartDebugSession" | "onDidChangeActiveDebugSession" | "onDidTerminateDebugSession"> = debug
    ) {
        super(getActiveSession, events);
    }

    protected resetData(): void {
        this.checkpoints = [];
    }

    override dispose(): void {
        this.disposed = true;
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
        }
        super.dispose();
    }

    async refresh(): Promise<void> {
        const session = this.ensureSession();
        if (!session) return;

        try {
            const response = await session.customRequest("getRollbackHistory", {
                includeNonCheckpoints: this.showAllEntries,
            });
            if (session !== this.activeSession) return;
            this.checkpoints = Array.isArray(response?.checkpoints) ? (response.checkpoints as CheckpointData[]) : [];
            this.commitSnapshot({ active: true, checkpoints: this.checkpoints });
        } catch (error) {
            logMessage(LogLevel.Debug, `getRollbackHistory error: ${error}`);
        }
    }

    toggleShowAll(): void {
        this.showAllEntries = !this.showAllEntries;
        void this.refresh();
    }

    async gotoCheckpoint(index: number): Promise<void> {
        if (!this.activeSession) return;

        try {
            await this.activeSession.customRequest("gotoCheckpoint", { index });
            if (this.refreshTimer) clearTimeout(this.refreshTimer);
            this.refreshTimer = setTimeout(() => {
                this.refreshTimer = null;
                if (!this.disposed) void this.refresh();
            }, 100);
        } catch (error) {
            window.showErrorMessage(`Failed to go to checkpoint: ${error}`);
        }
    }

    async trackVariable(variableName: string, storeName = "store"): Promise<void> {
        if (!this.activeSession) return;

        try {
            const response = await this.activeSession.customRequest("findVariableChanges", {
                variableName,
                storeName,
            });

            const changes = Array.isArray(response?.changes) ? response.changes : [];
            if (changes.length === 0) {
                window.showInformationMessage(`No changes found for variable '${variableName}'`);
                return;
            }

            interface ChangeItem {
                label: string;
                description: string;
                checkpointIndex: number;
            }

            const items: ChangeItem[] = changes.map((c: { checkpointIndex: number; oldValue: string; newValue: string }) => ({
                label: `Checkpoint ${c.checkpointIndex}`,
                description: `${c.oldValue} -> ${c.newValue}`,
                checkpointIndex: c.checkpointIndex,
            }));

            const selected = await window.showQuickPick(items, {
                placeHolder: `Select a checkpoint where '${variableName}' changed`,
            });

            if (selected) await this.gotoCheckpoint(selected.checkpointIndex);
        } catch (error) {
            window.showErrorMessage(`Failed to track variable: ${error}`);
        }
    }

    getChildren(element?: RollbackItem): ProviderResult<RollbackItem[]> {
        if (!this.activeSession) {
            return [new RollbackItem("No active debug session", TreeItemCollapsibleState.None, "info", { id: "rollback:noSession" })];
        }
        if (this.checkpoints.length === 0) {
            return [new RollbackItem("No rollback history available", TreeItemCollapsibleState.None, "info", { id: "rollback:empty" })];
        }

        if (!element) {
            const used = new Set<string>();
            return this.checkpoints
                .slice()
                .reverse()
                .map((cp) => {
                    const label = cp.statementText || cp.nodeType || `Checkpoint ${cp.index}`;
                    const hasVariables = Object.keys(cp.variableChanges ?? {}).length > 0;
                    const id = uniqueId("rollback:cp", `${cp.index}`, used);

                    return new RollbackItem(label, hasVariables ? TreeItemCollapsibleState.Collapsed : TreeItemCollapsibleState.None, "checkpoint", {
                        id,
                        description: cp.label || undefined,
                        checkpoint: cp,
                        children: hasVariables ? this.getVariableItems(id, cp) : undefined,
                    });
                });
        }

        return element.children || [];
    }

    private getVariableItems(parentId: string, checkpoint: CheckpointData): RollbackItem[] {
        const items: RollbackItem[] = [];
        const used = new Set<string>();
        for (const [storeName, variables] of Object.entries(checkpoint.variableChanges ?? {})) {
            for (const [varName, value] of Object.entries(variables ?? {})) {
                const displayStore = storeName === "store" ? "" : `${storeName}.`;
                const name = `${displayStore}${varName}`;
                items.push(
                    new RollbackItem(name, TreeItemCollapsibleState.None, "variable", {
                        id: uniqueId(`${parentId}:var`, name, used),
                        description: String(value),
                        variableName: varName,
                        storeName,
                    })
                );
            }
        }
        return items;
    }
}
