import * as fs from "node:fs";
import * as path from "node:path";

import {
    debug,
    DebugSession,
    Disposable,
    Event as VSCodeEvent,
    EventEmitter,
    ProviderResult,
    TreeDataProvider,
    TreeItem,
    Uri,
    workspace,
} from "vscode";

import { Configuration } from "../configuration";
import { isDebuggable, sdkRoots } from "../debugger";

export interface DebugEventSource {
    readonly activeDebugSession: DebugSession | undefined;
    readonly onDidStartDebugSession: typeof debug.onDidStartDebugSession;
    readonly onDidChangeActiveDebugSession: typeof debug.onDidChangeActiveDebugSession;
    readonly onDidTerminateDebugSession: typeof debug.onDidTerminateDebugSession;
    readonly onDidReceiveDebugSessionCustomEvent?: typeof debug.onDidReceiveDebugSessionCustomEvent;
}

/** Returns a collision-free tree item ID scoped to both prefix and key. */
export function uniqueId(prefix: string, key: string, used: Set<string>): string {
    const base = `${prefix}:${key}`;
    if (!used.has(base)) {
        used.add(base);
        return base;
    }
    let index = 1;
    while (used.has(`${base}#${index}`)) index++;
    const candidate = `${base}#${index}`;
    used.add(candidate);
    return candidate;
}

export interface DebugSessionTracker {
    current: () => DebugSession | null;
    set: (session: DebugSession | null) => void;
    disposables: Disposable[];
}

export function trackDebugSession(
    getActiveSession: () => DebugSession | undefined,
    events: Pick<DebugEventSource, "onDidStartDebugSession" | "onDidChangeActiveDebugSession" | "onDidTerminateDebugSession">,
    onChange: (session: DebugSession | null) => void
): DebugSessionTracker {
    const initial = getActiveSession();
    let active: DebugSession | null = isDebuggable(initial) ? initial : null;

    const set = (next: DebugSession | null) => {
        const normalized = isDebuggable(next ?? undefined) ? next : null;
        if (normalized === active) return;
        active = normalized;
        onChange(active);
    };

    const disposables: Disposable[] = [
        events.onDidStartDebugSession((session) => {
            if (isDebuggable(session)) set(session);
        }),
        events.onDidChangeActiveDebugSession((session) => {
            if (!session) set(null);
            else if (isDebuggable(session)) set(session);
        }),
        events.onDidTerminateDebugSession((terminated) => {
            if (terminated !== active) return;
            const next = getActiveSession();
            set(next && next !== terminated && isDebuggable(next) ? next : null);
        }),
    ];

    return { current: () => active, set, disposables };
}

/** Base TreeDataProvider with shared debug-session tracking and snapshot diffing. */
export abstract class DebugTreeProvider<T extends TreeItem> implements TreeDataProvider<T>, Disposable {
    protected readonly onDidChangeTreeDataEmitter = new EventEmitter<T | undefined | null | void>();
    readonly onDidChangeTreeData: VSCodeEvent<T | undefined | null | void> = this.onDidChangeTreeDataEmitter.event;

    protected snapshot = "";
    private readonly tracker: DebugSessionTracker;

    protected get activeSession(): DebugSession | null {
        return this.tracker.current();
    }

    constructor(
        private readonly getActiveSession: () => DebugSession | undefined = () => debug.activeDebugSession,
        events: Pick<DebugEventSource, "onDidStartDebugSession" | "onDidChangeActiveDebugSession" | "onDidTerminateDebugSession"> = debug
    ) {
        this.tracker = trackDebugSession(getActiveSession, events, () => {
            this.resetData();
            this.snapshot = "";
            this.onDidChangeTreeDataEmitter.fire();
        });
    }

    /** Ensures `activeSession` picks up the current session if needed; returns it or clears state if inactive. */
    protected ensureSession(): DebugSession | null {
        if (!this.activeSession) {
            const current = this.getActiveSession();
            if (isDebuggable(current)) this.tracker.set(current);
        }
        if (!this.activeSession) {
            this.resetData();
            this.commitSnapshot({ active: false });
            return null;
        }
        return this.activeSession;
    }

    /** Fires a tree refresh only when the serialized state changes (or `force` is true). */
    protected commitSnapshot(state: unknown, force = false): boolean {
        const next = JSON.stringify(state);
        if (!force && next === this.snapshot) return false;
        this.snapshot = next;
        this.onDidChangeTreeDataEmitter.fire();
        return true;
    }

    protected abstract resetData(): void;

    getTreeItem(element: T): TreeItem {
        return element;
    }

    abstract getChildren(element?: T): ProviderResult<T[]>;

    dispose(): void {
        for (const disposable of this.tracker.disposables) disposable.dispose();
        this.onDidChangeTreeDataEmitter.dispose();
    }
}

function isPathInside(parent: string, candidate: string): boolean {
    const fold = process.platform === "win32" || process.platform === "darwin";
    const resolvedParent = path.resolve(parent);
    const resolvedCandidate = path.resolve(candidate);
    const rel = path.relative(fold ? resolvedParent.toLowerCase() : resolvedParent, fold ? resolvedCandidate.toLowerCase() : resolvedCandidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function allowedRoots(): string[] {
    const roots: string[] = [];
    for (const folder of workspace.workspaceFolders ?? []) roots.push(folder.uri.fsPath);
    const exe = Configuration.getRenpyExecutablePath();
    if (exe) roots.push(...sdkRoots(exe));
    return roots;
}

function isAllowedDebugPath(candidate: string): boolean {
    const resolved = path.resolve(candidate);
    const fold = process.platform === "win32" || process.platform === "darwin";
    const normalized = fold ? resolved.toLowerCase() : resolved;
    for (const doc of workspace.textDocuments) {
        if (doc.uri.scheme !== "file") continue;
        const docPath = path.resolve(doc.uri.fsPath);
        if ((fold ? docPath.toLowerCase() : docPath) === normalized) return true;
    }
    return allowedRoots().some((root) => isPathInside(root, resolved));
}

/** Resolves a DAP-supplied file path safely within the workspace, open editors, or configured Ren'Py SDK. */
export function resolveDebugFileUri(file: string): Uri | null {
    if (!file || file.includes("\0")) return null;
    if (path.isAbsolute(file)) {
        const resolved = path.resolve(file);
        return isAllowedDebugPath(resolved) ? Uri.file(resolved) : null;
    }

    const cleaned = file.replaceAll("\\", "/").replace(/^\.\/+/, "");
    const folders = workspace.workspaceFolders ?? [];
    let firstSafe: string | null = null;
    for (const folder of folders) {
        const root = folder.uri.fsPath;
        const candidates: string[] = [];
        if (path.basename(root) === "game" && cleaned.startsWith("game/")) {
            candidates.push(path.resolve(root, cleaned.slice("game/".length)));
        }
        candidates.push(path.resolve(root, cleaned));
        if (path.basename(root) !== "game" && !cleaned.startsWith("game/")) {
            candidates.push(path.resolve(root, "game", cleaned));
        }
        const safe = candidates.filter((candidate) => isPathInside(root, candidate));
        const existing = safe.find((candidate) => fs.existsSync(candidate));
        if (existing) return Uri.file(existing);
        if (!firstSafe && safe.length > 0) firstSafe = safe[0];
    }
    return firstSafe ? Uri.file(firstSafe) : null;
}
