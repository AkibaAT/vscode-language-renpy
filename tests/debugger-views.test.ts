import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { expect } from "chai";
import * as sinon from "sinon";
import { DebugSession, EventEmitter, TreeItemCollapsibleState, TreeView, Uri, workspace, WorkspaceFolder } from "vscode";

import {
    DebugEventSource,
    refreshWhileVisible,
    RollbackItem,
    RollbackVisualizerProvider,
    SceneInspectorItem,
    SceneInspectorProvider,
} from "src/debugger-views";
import { resolveDebugFileUri, uniqueId } from "src/debugger-views/tree-utils";

function createDebugSource(initial?: DebugSession): DebugEventSource & {
    activeDebugSession: DebugSession | undefined;
    start(session: DebugSession): void;
    changeActive(session: DebugSession | undefined): void;
    terminate(session: DebugSession): void;
    dispose(): void;
} {
    const startEmitter = new EventEmitter<DebugSession>();
    const changeEmitter = new EventEmitter<DebugSession | undefined>();
    const terminateEmitter = new EventEmitter<DebugSession>();
    const source = {
        activeDebugSession: initial,
        onDidStartDebugSession: startEmitter.event,
        onDidChangeActiveDebugSession: changeEmitter.event,
        onDidTerminateDebugSession: terminateEmitter.event,
        start(session: DebugSession) {
            startEmitter.fire(session);
        },
        changeActive(session: DebugSession | undefined) {
            source.activeDebugSession = session;
            changeEmitter.fire(session);
        },
        terminate(session: DebugSession) {
            if (source.activeDebugSession === session) source.activeDebugSession = undefined;
            terminateEmitter.fire(session);
        },
        dispose() {
            startEmitter.dispose();
            changeEmitter.dispose();
            terminateEmitter.dispose();
        },
    };
    return source;
}

function createNonDebuggableSession(): DebugSession {
    return {
        type: "renpy",
        configuration: { request: "launch", debugServer: false },
        customRequest: () => Promise.reject(new Error("Should not call customRequest on non-debuggable session")),
    } as unknown as DebugSession;
}

function createSession(handlers: Record<string, (args?: Record<string, unknown>) => unknown>): DebugSession {
    return {
        type: "renpy",
        configuration: { request: "attach" },
        customRequest: async (command: string, args?: Record<string, unknown>) => {
            const handler = handlers[command];
            if (!handler) throw new Error(`Unexpected command: ${command}`);
            return await handler(args);
        },
    } as unknown as DebugSession;
}

describe("debugger views", () => {
    describe("scene inspector", () => {
        let provider: SceneInspectorProvider | undefined;

        afterEach(() => {
            provider?.dispose();
            provider = undefined;
            sinon.restore();
        });

        it("diffs snapshots, uses screen itemType, assigns stable ids, and clears on session events", async () => {
            const session = createSession({
                getSceneState: () => ({
                    images: [
                        { tag: "eileen", layer: "master", attributes: ["happy"], file: "/game/images/eileen.png" },
                        { tag: "eileen", layer: "overlay", attributes: ["happy"], file: "/game/images/eileen.png" },
                    ],
                    screens: [
                        { name: "hud", type: "screen" },
                        { name: "say", type: "screen", layer: "screens" },
                    ],
                    audio: { music: "theme.ogg" },
                    currentLabel: "start",
                    currentLine: 10,
                }),
            });
            const events = createDebugSource(session);

            provider = new SceneInspectorProvider(() => events.activeDebugSession, events);
            const changes = sinon.spy();
            provider.onDidChangeTreeData(changes);

            await provider.refresh();
            expect(changes.callCount).to.equal(1);
            await provider.refresh();
            expect(changes.callCount).to.equal(1);

            const roots = (await provider.getChildren()) as SceneInspectorItem[];
            expect(roots.map((r) => r.id)).to.deep.equal([
                "sceneInspector:location",
                "sceneInspector:images",
                "sceneInspector:screens",
                "sceneInspector:audio",
            ]);
            const layers = (await provider.getChildren(roots[1])) as SceneInspectorItem[];
            const masterImg = (await provider.getChildren(layers[0])) as SceneInspectorItem[];
            const overlayImg = (await provider.getChildren(layers[1])) as SceneInspectorItem[];
            expect(masterImg[0].id).to.equal("sceneInspector:image:master:eileen happy");
            expect(overlayImg[0].id).to.equal("sceneInspector:image:overlay:eileen happy");

            const screens = (await provider.getChildren(roots[2])) as SceneInspectorItem[];
            expect(screens[0].itemType).to.equal("screen");
            expect(screens[0].id).to.equal("sceneInspector:screen:hud");
            expect(screens[0].description).to.equal("screen");
            expect(screens[1].description).to.equal("screens");

            // Starting or activating an unrelated non-debuggable session must not clear the active debuggable session.
            const nonDebuggable = createNonDebuggableSession();
            events.start(nonDebuggable);
            events.changeActive(nonDebuggable);
            expect(changes.callCount).to.equal(1);
            expect(((await provider.getChildren()) as SceneInspectorItem[])[0].id).to.equal("sceneInspector:location");

            // Terminating the active debug session clears the view.
            events.terminate(session);
            expect(changes.callCount).to.equal(2);
            const empty = (await provider.getChildren()) as SceneInspectorItem[];
            expect(empty[0].id).to.equal("sceneInspector:noSession");

            events.dispose();
        });

        it("displays request errors instead of silently hiding failures", async () => {
            const failing = createSession({
                getSceneState: () => Promise.reject(new Error("scene query failed")),
            });
            provider = new SceneInspectorProvider(() => failing);
            await provider.refresh();
            const items = (await provider.getChildren()) as SceneInspectorItem[];
            expect(items[0].id).to.equal("sceneInspector:error");
            expect(items[0].label).to.equal("scene query failed");
        });

        it("folds layered image attributes and defined layered images into Scene Inspector and clears details cache on force refresh", async () => {
            let detailCalls = 0;
            const session = createSession({
                getSceneState: () => ({
                    images: [
                        { tag: "eileen", layer: "master", attributes: ["happy"], isLayered: true },
                        { tag: "clone", layer: "master", attributes: ["sad"], isLayered: true },
                    ],
                    screens: [],
                    audio: {},
                    currentLabel: "start",
                    currentLine: 10,
                }),
                getLayeredImages: () => ({ images: [{ name: "eileen", attributeCount: 2, groupCount: 0 }] }),
                getShownLayeredImages: () => ({
                    images: [
                        { tag: "eileen", layer: "master", baseName: "eileen", fullName: "eileen happy", activeAttributes: ["happy"] },
                        { tag: "clone", layer: "master", baseName: "eileen", fullName: "clone sad", activeAttributes: ["sad"] },
                    ],
                }),
                getLayeredImageDetails: () => {
                    detailCalls++;
                    return {
                        attributes: [
                            { name: "happy", group: null, isActive: true, isDefault: false },
                            { name: "sad", group: null, isActive: false, isDefault: false },
                        ],
                    };
                },
            });

            provider = new SceneInspectorProvider(() => session);
            await provider.refresh();

            const roots = (await provider.getChildren()) as SceneInspectorItem[];
            expect(roots.map((r) => r.id)).to.deep.equal([
                "sceneInspector:location",
                "sceneInspector:images",
                "sceneInspector:screens",
                "sceneInspector:audio",
                "sceneInspector:layeredImages",
            ]);

            const allLayered = (await provider.getChildren(roots[4])) as SceneInspectorItem[];
            expect(allLayered[0].id).to.equal("sceneInspector:layeredImage:eileen");
            expect(allLayered[0].contextValue).to.equal("layeredImage");

            const masterLayers = (await provider.getChildren(roots[1])) as SceneInspectorItem[];
            const shown = (await provider.getChildren(masterLayers[0])) as SceneInspectorItem[];

            // Reconciles active state per shown tag for aliased layered images.
            expect(shown[1].showStatementName).to.equal("eileen sad as clone");
            const cloneAttrs = (await provider.getChildren(shown[1])) as SceneInspectorItem[];
            expect(cloneAttrs.map((a) => [a.attribute?.name, a.attribute?.isActive])).to.deep.equal([
                ["happy", false],
                ["sad", true],
            ]);
            expect(detailCalls).to.equal(1);

            await provider.refresh();
            await provider.getChildren(shown[0]);
            expect(detailCalls).to.equal(1);

            await provider.refresh(true);
            await provider.getChildren(shown[0]);
            expect(detailCalls).to.equal(2);
        });

        it("surfaces subsequent getSceneState errors even when stale state exists", async () => {
            let shouldFail = false;
            const session = createSession({
                getSceneState: () => {
                    if (shouldFail) throw new Error("connection lost");
                    return { images: [], screens: [], audio: {}, currentLabel: "start", currentLine: 1 };
                },
                getLayeredImages: () => ({ images: [] }),
                getShownLayeredImages: () => ({ images: [] }),
            });

            provider = new SceneInspectorProvider(() => session);
            await provider.refresh();
            shouldFail = true;
            await provider.refresh();

            const roots = (await provider.getChildren()) as SceneInspectorItem[];
            expect(roots[0].id).to.equal("sceneInspector:error");
            expect(roots[0].label).to.equal("connection lost");
        });

        it("formats numeric and Ren'Py absolute/relative position objects and shows layered components", async () => {
            const session = createSession({
                getSceneState: () => ({
                    images: [
                        {
                            tag: "bg",
                            layer: "master",
                            attributes: ["room"],
                            position: { xpos: { absolute: 100, relative: 0 }, ypos: { absolute: -10, relative: 0.5 } },
                            file: "/game/images/bg.png",
                        },
                        {
                            tag: "eileen",
                            layer: "master",
                            attributes: ["happy"],
                            position: { xpos: 0.5 },
                            isLayered: true,
                            components: [{ name: "mood:happy", group: "mood", attribute: "happy", type: "Image", file: "/game/images/happy.png" }],
                        },
                    ],
                    screens: [],
                    audio: {},
                    currentLabel: "start",
                    currentLine: 12,
                }),
                getLayeredImages: () => ({ images: [{ name: "eileen", attributeCount: 1, groupCount: 1 }] }),
                getShownLayeredImages: () => ({
                    images: [{ tag: "eileen", layer: "master", baseName: "eileen", fullName: "eileen happy", activeAttributes: ["happy"] }],
                }),
                getLayeredImageDetails: () => ({
                    attributes: [{ name: "happy", group: "mood", isActive: true, isDefault: true }],
                }),
            });

            provider = new SceneInspectorProvider(() => session);
            await provider.refresh();

            const roots = (await provider.getChildren()) as SceneInspectorItem[];
            const layers = (await provider.getChildren(roots[1])) as SceneInspectorItem[];
            const images = (await provider.getChildren(layers[0])) as SceneInspectorItem[];
            expect(images[0].description).to.equal("(100px, 0.50-10px)");
            expect(images[1].description).to.equal("x=0.50");

            const layeredChildren = (await provider.getChildren(images[1])) as SceneInspectorItem[];
            const componentsGroup = layeredChildren.find((item) => item.label === "Components");
            expect(componentsGroup).to.not.equal(undefined);
            const components = (await provider.getChildren(componentsGroup)) as SceneInspectorItem[];
            expect(components[0].label).to.equal("mood: happy");
            expect(components[0].filePath).to.equal("/game/images/happy.png");
            expect(components[0].command?.command).to.equal("renpy.sceneInspector.openFile");
        });
    });

    describe("uniqueId helper", () => {
        it("avoids collisions across prefixes and literal #N suffixes", () => {
            const used = new Set<string>();
            expect(uniqueId("layer:a", "foo", used)).to.equal("layer:a:foo");
            expect(uniqueId("layer:b", "foo", used)).to.equal("layer:b:foo");
            expect(uniqueId("layer:a", "foo", used)).to.equal("layer:a:foo#1");
            expect(uniqueId("layer:a", "foo#1", used)).to.equal("layer:a:foo#1#1");
            expect(uniqueId("layer:a", "foo", used)).to.equal("layer:a:foo#2");
        });
    });

    describe("resolveDebugFileUri", () => {
        let dir: string;

        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), "renpy-debug-uri-"));
        });

        afterEach(() => {
            sinon.restore();
            fs.rmSync(dir, { recursive: true, force: true });
        });

        it("checks all workspace folders for an existing file before falling back", () => {
            const first = path.join(dir, "project-a");
            const second = path.join(dir, "project-b");
            const target = path.join(second, "game", "chapter2.rpy");
            fs.mkdirSync(path.join(first, "game"), { recursive: true });
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, "label start:\n    pass\n");

            const folders: WorkspaceFolder[] = [
                { uri: Uri.file(first), name: "project-a", index: 0 },
                { uri: Uri.file(second), name: "project-b", index: 1 },
            ];
            sinon.stub(workspace, "workspaceFolders").value(folders);

            expect(resolveDebugFileUri("game/chapter2.rpy")?.fsPath).to.equal(target);
            expect(resolveDebugFileUri("game/missing.rpy")?.fsPath).to.equal(path.join(first, "game", "missing.rpy"));
            expect(resolveDebugFileUri("../../etc/passwd")).to.equal(null);
        });
    });

    describe("refreshWhileVisible", () => {
        it("polls only while visible, ignores non-debuggable starts, handles early start, and avoids overlapping ticks", async () => {
            const clock = sinon.useFakeTimers();
            const visibilityEmitter = new EventEmitter<{ visible: boolean }>();
            const view = {
                visible: false,
                onDidChangeVisibility: visibilityEmitter.event,
                dispose: () => visibilityEmitter.dispose(),
            } as unknown as TreeView<unknown>;
            const events = createDebugSource(undefined);

            let calls = 0;
            let resolvePending: (() => void) | undefined;
            const refresh = () => {
                calls++;
                return new Promise<void>((resolve) => {
                    resolvePending = resolve;
                });
            };

            const disposables = refreshWhileVisible(view, refresh, 1000, events);
            try {
                const session = createSession({});

                // Hidden view does not refresh when session starts.
                events.start(session);
                await clock.tickAsync(3000);
                expect(calls).to.equal(0);

                // Becoming visible triggers initial refresh even though activeDebugSession is still undefined.
                (view as { visible: boolean }).visible = true;
                visibilityEmitter.fire({ visible: true });
                expect(calls).to.equal(1);

                // Overlapping timer ticks wait for the in-flight refresh.
                await clock.tickAsync(3000);
                expect(calls).to.equal(1);

                resolvePending?.();
                await Promise.resolve();
                await Promise.resolve();

                // Starting a non-debuggable session does not kill polling.
                events.start(createNonDebuggableSession());
                await clock.tickAsync(1000);
                expect(calls).to.equal(2);
                resolvePending?.();
                await Promise.resolve();
                await Promise.resolve();

                // Terminating the debuggable session stops polling.
                events.terminate(session);
                await clock.tickAsync(3000);
                expect(calls).to.equal(2);
            } finally {
                disposables.forEach((d) => d.dispose());
                visibilityEmitter.dispose();
                events.dispose();
                clock.restore();
            }
        });
    });

    describe("rollback visualizer", () => {
        let provider: RollbackVisualizerProvider | undefined;

        afterEach(() => {
            provider?.dispose();
            provider = undefined;
            sinon.restore();
        });

        it("diffs snapshots and assigns stable ids", async () => {
            let text = "Hello";
            const session = createSession({
                getRollbackHistory: () => ({
                    checkpoints: [
                        {
                            index: 1,
                            identifier: [1, 0],
                            isCheckpoint: true,
                            isHardCheckpoint: true,
                            isCurrent: true,
                            filename: "script.rpy",
                            line: 5,
                            label: "start",
                            nodeType: "Say",
                            statementText: text,
                            variableChanges: { store: { score: "1" } },
                        },
                    ],
                }),
            });

            provider = new RollbackVisualizerProvider(() => session);
            const changes = sinon.spy();
            provider.onDidChangeTreeData(changes);

            await provider.refresh();
            expect(changes.callCount).to.equal(1);
            await provider.refresh();
            expect(changes.callCount).to.equal(1);

            const roots = (await provider.getChildren()) as RollbackItem[];
            expect(roots[0].id).to.equal("rollback:cp:1");
            const vars = (await provider.getChildren(roots[0])) as RollbackItem[];
            expect(vars[0].id).to.equal("rollback:cp:1:var:score");

            text = "World";
            await provider.refresh();
            expect(changes.callCount).to.equal(2);
        });

        it("handles checkpoints with missing variableChanges", async () => {
            const session = createSession({
                getRollbackHistory: () => ({
                    checkpoints: [
                        {
                            index: 2,
                            identifier: [2, 0],
                            isCheckpoint: true,
                            isHardCheckpoint: false,
                            isCurrent: false,
                            filename: "script.rpy",
                            line: 8,
                            label: "start",
                            nodeType: "Say",
                            statementText: "No vars",
                        },
                    ],
                }),
            });

            provider = new RollbackVisualizerProvider(() => session);
            await provider.refresh();
            const roots = (await provider.getChildren()) as RollbackItem[];
            expect(roots).to.have.lengthOf(1);
            expect(roots[0].collapsibleState).to.equal(TreeItemCollapsibleState.None);
            expect(await provider.getChildren(roots[0])).to.deep.equal([]);
        });
    });
});
