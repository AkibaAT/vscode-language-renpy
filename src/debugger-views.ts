import { commands, debug, DebugSession, Disposable, env, ExtensionContext, TreeView, window, workspace } from "vscode";

import { openFileAtLine } from "src/utilities/editor";
import { MEDIA_EXT_REGEX } from "src/utilities/media-extensions";

import { RollbackItem, RollbackVisualizerProvider } from "./debugger-views/rollback-view";
import { SceneInspectorItem, SceneInspectorProvider } from "./debugger-views/scene-inspector";
import { DebugEventSource, resolveDebugFileUri, trackDebugSession } from "./debugger-views/tree-utils";
import { isDebuggable } from "./debugger";
import { LOCATION_EVENT } from "./follow-cursor";

export { RollbackItem, RollbackVisualizerProvider } from "./debugger-views/rollback-view";
export { SceneInspectorItem, SceneInspectorProvider } from "./debugger-views/scene-inspector";
export type { DebugEventSource } from "./debugger-views/tree-utils";

/** Polls a tree view only while it is visible and a debuggable session is active. */
export function refreshWhileVisible(
    view: TreeView<unknown>,
    refresh: () => Promise<void>,
    intervalMs = 2000,
    source: DebugEventSource = debug
): Disposable[] {
    let timer: NodeJS.Timeout | null = null;
    let inFlight = false;
    let pendingRefresh = false;

    const run = () => {
        if (inFlight || !view.visible || !isDebuggable(tracker.current() ?? undefined)) return;
        inFlight = true;
        void refresh()
            .catch(() => undefined)
            .finally(() => {
                inFlight = false;
                if (pendingRefresh) {
                    pendingRefresh = false;
                    run();
                }
            });
    };

    const sync = (session: DebugSession | null, switched: boolean) => {
        const shouldPoll = view.visible && session !== null;
        if (shouldPoll && !timer) {
            run();
            timer = setInterval(run, intervalMs);
        } else if (shouldPoll && switched) {
            if (inFlight) pendingRefresh = true;
            else run();
        } else if (!shouldPoll && timer) {
            pendingRefresh = false;
            clearInterval(timer);
            timer = null;
        }
    };

    const tracker = trackDebugSession(
        () => source.activeDebugSession,
        source,
        (session) => sync(session, true)
    );

    const customEventDisposable = source.onDidReceiveDebugSessionCustomEvent?.((event) => {
        if (event.event !== LOCATION_EVENT || event.session !== tracker.current() || !view.visible) return;
        if (inFlight) pendingRefresh = true;
        else run();
    });

    sync(tracker.current(), false);
    return [
        view,
        view.onDidChangeVisibility(() => {
            if (!tracker.current() && isDebuggable(source.activeDebugSession)) {
                tracker.set(source.activeDebugSession);
            } else {
                sync(tracker.current(), false);
            }
        }),
        ...(customEventDisposable ? [customEventDisposable] : []),
        ...tracker.disposables,
        new Disposable(() => {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
        }),
    ];
}

export function registerDebuggerViews(context: ExtensionContext): Disposable[] {
    const disposables: Disposable[] = [];

    const navigateToLocation = async (filePath: string, lineNumber: number, description: string) => {
        const uri = resolveDebugFileUri(filePath);
        if (!uri) return;
        try {
            await openFileAtLine(uri, lineNumber - 1, { preview: true });
        } catch {
            window.showErrorMessage(`Failed to open ${description}: ${filePath}:${lineNumber}`);
        }
    };

    const sceneInspectorProvider = new SceneInspectorProvider();
    const sceneInspector = window.createTreeView("renpySceneInspector", {
        treeDataProvider: sceneInspectorProvider,
        showCollapseAll: true,
    });
    disposables.push(
        sceneInspectorProvider,
        ...refreshWhileVisible(sceneInspector, () => sceneInspectorProvider.refresh(), 2500),
        commands.registerCommand("renpy.sceneInspector.refresh", () => sceneInspectorProvider.refresh(true)),
        commands.registerCommand("renpy.sceneInspector.openFile", async (arg1: string | SceneInspectorItem) => {
            const filePath = arg1 && typeof arg1 === "object" && "filePath" in arg1 ? arg1.filePath : typeof arg1 === "string" ? arg1 : undefined;
            const uri = filePath ? resolveDebugFileUri(filePath) : null;
            if (!uri) return;
            try {
                if (MEDIA_EXT_REGEX.test(uri.fsPath) || /\.bmp$/i.test(uri.fsPath)) {
                    await commands.executeCommand("vscode.open", uri, { preview: true });
                } else {
                    const doc = await workspace.openTextDocument(uri);
                    await window.showTextDocument(doc, { preview: true });
                }
            } catch {
                window.showErrorMessage(`Failed to open file: ${filePath}`);
            }
        }),
        commands.registerCommand("renpy.sceneInspector.goToDefinition", async (arg1: string | SceneInspectorItem, lineNumber?: number) => {
            if (arg1 && typeof arg1 === "object" && "definitionLocation" in arg1) {
                if (arg1.definitionLocation) await navigateToLocation(arg1.definitionLocation.file, arg1.definitionLocation.line, "definition");
            } else if (typeof arg1 === "string" && lineNumber !== undefined) {
                await navigateToLocation(arg1, lineNumber, "definition");
            }
        }),
        commands.registerCommand("renpy.sceneInspector.toggleAttribute", async (item: SceneInspectorItem) => {
            if (item?.attribute && item?.imageTag) {
                await sceneInspectorProvider.toggleAttribute(item.imageTag, item.attribute.name, !item.attribute.isActive);
            }
        }),
        commands.registerCommand("renpy.sceneInspector.previewLayeredImage", async (item: SceneInspectorItem) => {
            const imageName = item?.imageInfo?.name ?? item?.shownLayered?.baseName;
            if (imageName) await sceneInspectorProvider.previewLayeredImage(imageName);
        }),
        commands.registerCommand("renpy.sceneInspector.copyShowStatement", async (item: SceneInspectorItem) => {
            const fullName = item?.showStatementName ?? item?.shownLayered?.fullName ?? item?.imageInfo?.name;
            if (!fullName) return;
            const statement = `show ${fullName}`;
            await env.clipboard.writeText(statement);
            window.showInformationMessage(`Copied "${statement}" to clipboard.`);
        })
    );

    const rollbackVisualizerProvider = new RollbackVisualizerProvider();
    const rollbackVisualizer = window.createTreeView("renpyRollbackVisualizer", {
        treeDataProvider: rollbackVisualizerProvider,
        showCollapseAll: true,
    });
    disposables.push(
        rollbackVisualizerProvider,
        ...refreshWhileVisible(rollbackVisualizer, () => rollbackVisualizerProvider.refresh(), 2500),
        commands.registerCommand("renpy.rollbackVisualizer.refresh", () => rollbackVisualizerProvider.refresh()),
        commands.registerCommand("renpy.rollbackVisualizer.toggleShowAll", () => rollbackVisualizerProvider.toggleShowAll()),
        commands.registerCommand("renpy.rollbackVisualizer.gotoCheckpoint", async (item: RollbackItem) => {
            if (item?.checkpoint) await rollbackVisualizerProvider.gotoCheckpoint(item.checkpoint.index);
        }),
        commands.registerCommand("renpy.rollbackVisualizer.trackVariable", async (item: RollbackItem) => {
            if (item?.variableName) await rollbackVisualizerProvider.trackVariable(item.variableName, item.storeName || "store");
        }),
        commands.registerCommand("renpy.rollbackVisualizer.goToSource", async (filePath: string, lineNumber: number) => {
            await navigateToLocation(filePath, lineNumber, "source");
        })
    );

    context.subscriptions.push(...disposables);
    return disposables;
}
