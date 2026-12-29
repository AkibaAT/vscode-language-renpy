import { createHash } from "node:crypto";
import { access, mkdtemp, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
    CancellationToken,
    commands,
    debug,
    Disposable,
    Hover,
    HoverProvider,
    languages,
    MarkdownString,
    Position,
    Range,
    TextDocument,
    Uri,
    ViewColumn,
    workspace,
} from "vscode";

import type { AudioMediaHoverTarget, ImageMediaHoverTarget, VideoMediaHoverTarget } from "src/features/media-preview";
import { errorMessage, escapeHtml, formatBytes, isUnsupportedRequestError } from "src/utilities/format";
import { isRenpyDocument, RENPY_DOCUMENT_SELECTOR } from "src/utilities/vscode-workspace";

import { isDebuggable } from "./debugger";
import { requestMediaHover } from "./lsp-client";

const ENABLED_COMMANDS = ["renpy.mediaPreview.openFile", "renpy.mediaPreview.revealFile"] as const;

const LIVE_CACHE_TTL_MS = 5000;
const LIVE_CACHE_MAX = 24;
const LIVE_PREVIEW_FILES_MAX = 32;
const LIVE_REQUEST_TIMEOUT_MS = 1500;
// VS Code truncates MarkdownString values at 100,000 characters, slicing large
// inline data: URLs mid-tag so the raw <img> HTML renders as plain text.
const MAX_INLINE_PNG_BYTES = 67_500;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface RawLiveRenderResponse {
    pngBase64: string;
    width: number;
    height: number;
    naturalWidth: number;
    naturalHeight: number;
}

interface LiveRenderResult {
    pngBytes: Buffer;
    width: number;
    height: number;
    naturalWidth: number;
    naturalHeight: number;
}

export interface LivePreviewStore {
    resolveUri(pngBytes: Buffer): Promise<string | null>;
    dispose(): Promise<void>;
}

export function decodeLivePng(pngBase64: string): Buffer | null {
    const cleaned = pngBase64.replace(/\s+/g, "");
    if (!cleaned || !/^[A-Za-z0-9+/]+=*$/.test(cleaned)) return null;
    const bytes = Buffer.from(cleaned, "base64");
    if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
    return bytes;
}

export function createLivePreviewStore(options?: { rootDir?: string; maxFiles?: number }): LivePreviewStore {
    const rootDir = options?.rootDir ?? os.tmpdir();
    const maxFiles = Math.max(1, options?.maxFiles ?? LIVE_PREVIEW_FILES_MAX);
    const files = new Map<string, string>();
    const inFlight = new Map<string, Promise<string | null>>();
    let dirPromise: Promise<string> | null = null;
    let disposed = false;
    let seq = 0;

    async function ensureDir(): Promise<string | null> {
        if (disposed) return null;
        if (!dirPromise) {
            dirPromise = mkdtemp(path.join(rootDir, "okapy-preview-")).catch((error) => {
                dirPromise = null;
                throw error;
            });
        }
        const dir = await dirPromise;
        if (disposed) {
            await rm(dir, { recursive: true, force: true }).catch(() => undefined);
            return null;
        }
        return dir;
    }

    function inlineFallback(pngBytes: Buffer): string | null {
        if (pngBytes.length > MAX_INLINE_PNG_BYTES) return null;
        return `data:image/png;base64,${pngBytes.toString("base64")}`;
    }

    return {
        async resolveUri(pngBytes: Buffer): Promise<string | null> {
            if (disposed) return null;
            const hash = createHash("sha256").update(pngBytes).digest("hex").slice(0, 24);
            const cached = files.get(hash);
            if (cached) {
                try {
                    await access(cached);
                    files.delete(hash);
                    files.set(hash, cached);
                    return Uri.file(cached).toString();
                } catch {
                    files.delete(hash);
                }
            }

            const existingWrite = inFlight.get(hash);
            if (existingWrite) return existingWrite;

            const writeTask = (async (): Promise<string | null> => {
                let tmpPath: string | null = null;
                try {
                    const dir = await ensureDir();
                    if (!dir) return null;
                    const filePath = path.join(dir, `${hash}.png`);
                    tmpPath = `${filePath}.${process.pid}.${++seq}.tmp`;
                    await writeFile(tmpPath, pngBytes);
                    await rename(tmpPath, filePath);
                    tmpPath = null;
                    if (disposed) {
                        await unlink(filePath).catch(() => undefined);
                        return null;
                    }
                    files.delete(hash);
                    files.set(hash, filePath);
                    while (files.size > maxFiles) {
                        const oldest = files.entries().next().value;
                        if (!oldest) break;
                        const [oldestKey, oldestPath] = oldest;
                        files.delete(oldestKey);
                        await unlink(oldestPath).catch(() => undefined);
                    }
                    return Uri.file(filePath).toString();
                } catch {
                    if (tmpPath) {
                        await unlink(tmpPath).catch(() => undefined);
                    }
                    return disposed ? null : inlineFallback(pngBytes);
                } finally {
                    inFlight.delete(hash);
                }
            })();

            inFlight.set(hash, writeTask);
            return writeTask;
        },

        async dispose(): Promise<void> {
            disposed = true;
            files.clear();
            inFlight.clear();
            const pendingDir = dirPromise;
            dirPromise = null;
            if (!pendingDir) return;
            try {
                const dir = await pendingDir;
                await rm(dir, { recursive: true, force: true });
            } catch {
                // Directory creation failed or was already cleaned up.
            }
        },
    };
}

export function commandLink(label: string, command: string, args?: unknown): string {
    const query = args === undefined ? "" : `?${encodeURIComponent(JSON.stringify(args)).replaceAll("(", "%28").replaceAll(")", "%29")}`;
    return `[${label}](command:${command}${query})`;
}

function createMarkdown(): MarkdownString {
    const md = new MarkdownString("", true);
    md.supportHtml = true;
    md.supportThemeIcons = true;
    md.isTrusted = { enabledCommands: [...ENABLED_COMMANDS] };
    return md;
}

export function escapeMarkdown(text: string): string {
    return escapeHtml(text.replace(/\r?\n/g, " ")).replace(/([\\*_`[\]()~|$])/g, "\\$1");
}

export function inlineCode(text: string): string {
    const safe = text.replace(/\r?\n/g, " ");
    let maxRun = 0;
    for (const match of safe.matchAll(/`+/g)) {
        if (match[0].length > maxRun) maxRun = match[0].length;
    }
    const fence = "`".repeat(maxRun + 1);
    const pad = safe.startsWith("`") || safe.endsWith("`") || safe.startsWith(" ") || safe.endsWith(" ") ? " " : "";
    return `${fence}${pad}${safe}${pad}${fence}`;
}

async function fileSize(filePath: string): Promise<number | null> {
    try {
        const info = await stat(filePath);
        return info.size;
    } catch {
        return null;
    }
}

/** Registers hover previews and related commands for media references. */
export function registerMediaHover(): Disposable[] {
    const unsupportedSessions = new Set<string>();
    const liveCache = new Map<string, { at: number; value: LiveRenderResult }>();
    const previewStore = createLivePreviewStore();
    const allowedPaths = new Set<string>();

    const allowPath = (filePath: string): void => {
        const resolved = path.resolve(filePath);
        allowedPaths.delete(resolved);
        allowedPaths.add(resolved);
        if (allowedPaths.size > 64) {
            const oldest = allowedPaths.values().next().value;
            if (oldest !== undefined) allowedPaths.delete(oldest);
        }
    };

    const clearLiveCache = () => liveCache.clear();

    async function requestLiveRender(imageName: string[], maxHeight: number): Promise<LiveRenderResult | null> {
        const session = debug.activeDebugSession;
        if (!isDebuggable(session) || unsupportedSessions.has(session.id) || imageName.length === 0) return null;

        const maxWidth = Math.round(maxHeight * 2);
        const key = `${session.id}|${imageName.join(" ")}|${maxWidth}x${maxHeight}`;
        const cached = liveCache.get(key);
        if (cached && Date.now() - cached.at < LIVE_CACHE_TTL_MS) {
            return cached.value;
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Live preview timeout")), LIVE_REQUEST_TIMEOUT_MS);
            });
            const request = Promise.resolve(session.customRequest("renderImagePreview", { imageName, maxWidth, maxHeight }));
            request.catch(() => undefined);
            const result = (await Promise.race([request, timeout])) as RawLiveRenderResponse | undefined;
            if (!result || typeof result.pngBase64 !== "string") return null;
            const pngBytes = decodeLivePng(result.pngBase64);
            if (!pngBytes) return null;
            if (!Number.isFinite(result.height) || result.height <= 0) return null;
            if (!Number.isFinite(result.naturalWidth) || result.naturalWidth <= 0) return null;
            if (!Number.isFinite(result.naturalHeight) || result.naturalHeight <= 0) return null;
            const sanitized: LiveRenderResult = {
                pngBytes,
                width: Number.isFinite(result.width) && result.width > 0 ? Math.round(result.width) : Math.round(result.naturalWidth),
                height: Math.max(1, Math.min(maxHeight, Math.round(result.height))),
                naturalWidth: Math.round(result.naturalWidth),
                naturalHeight: Math.round(result.naturalHeight),
            };
            liveCache.set(key, { at: Date.now(), value: sanitized });
            if (liveCache.size > LIVE_CACHE_MAX) {
                const oldest = liveCache.keys().next().value;
                if (oldest !== undefined) liveCache.delete(oldest);
            }
            return sanitized;
        } catch (error) {
            if (isUnsupportedRequestError(errorMessage(error))) {
                unsupportedSessions.add(session.id);
            }
            return null;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function renderImageHover(target: ImageMediaHoverTarget, maxHeight: number): Promise<MarkdownString | null> {
        const md = createMarkdown();
        let hasPreview = false;
        const metaParts: string[] = [];

        if (target.imageName && target.imageName.length > 0) {
            let usedImageName = target.imageName;
            let live = await requestLiveRender(target.imageName, maxHeight);
            if (!live && target.fallbackImageName && target.fallbackImageName.length > 0) {
                live = await requestLiveRender(target.fallbackImageName, maxHeight);
                usedImageName = target.fallbackImageName;
            }
            if (live) {
                const previewUri = await previewStore.resolveUri(live.pngBytes);
                if (previewUri) {
                    hasPreview = true;
                    md.appendMarkdown(`<img src="${escapeHtml(previewUri)}" height="${live.height}" alt="${escapeHtml(target.title)}" />\n\n`);
                    metaParts.push("Live render", `${live.naturalWidth}x${live.naturalHeight}`);
                    if (target.fallbackImageName && usedImageName === target.imageName) {
                        metaParts.push(inlineCode(usedImageName.join(" ")));
                    }
                }
            }
        }

        if (!hasPreview && target.file) {
            const size = await fileSize(target.file.path);
            hasPreview = true;
            const previewUri = Uri.file(target.file.path).toString();
            md.appendMarkdown(`<img src="${escapeHtml(previewUri)}" height="${maxHeight}" alt="${escapeHtml(target.title)}" />\n\n`);
            metaParts.push(inlineCode(target.file.name));
            if (size !== null) metaParts.push(formatBytes(size));
        }

        if (!hasPreview) return null;

        md.appendMarkdown(`**${escapeMarkdown(target.title)}**`);
        if (metaParts.length > 0) {
            md.appendMarkdown(` - ${metaParts.join(" | ")}`);
        }
        if (target.note) {
            md.appendMarkdown(`\n\n_${escapeMarkdown(target.note)}_`);
        }

        if (target.file) {
            allowPath(target.file.path);
            md.appendMarkdown(`\n\n${commandLink("$(file-media) Open File", "renpy.mediaPreview.openFile", target.file.path)}`);
        }

        return md;
    }

    async function renderAudioHover(target: AudioMediaHoverTarget): Promise<MarkdownString> {
        const size = await fileSize(target.path);
        const ext = path.extname(target.path).replace(".", "").toUpperCase() || "AUDIO";
        const md = createMarkdown();
        const details = [target.channel ? `channel: ${inlineCode(target.channel)}` : "", ext, size !== null ? formatBytes(size) : ""].filter(Boolean);
        md.appendMarkdown(`$(unmute) **${escapeMarkdown(target.name)}**`);
        if (details.length > 0) {
            md.appendMarkdown(` - ${details.join(" | ")}`);
        }
        allowPath(target.path);
        const actions = [
            commandLink("$(file-media) Open File", "renpy.mediaPreview.openFile", target.path),
            commandLink("$(folder-opened) Reveal in Explorer", "renpy.mediaPreview.revealFile", target.path),
        ];
        md.appendMarkdown(`\n\n${actions.join("  |  ")}`);
        return md;
    }

    async function renderVideoHover(target: VideoMediaHoverTarget): Promise<MarkdownString> {
        const size = await fileSize(target.path);
        const ext = path.extname(target.path).replace(".", "").toUpperCase() || "VIDEO";
        const md = createMarkdown();
        const details = [ext, size !== null ? formatBytes(size) : ""].filter(Boolean);
        md.appendMarkdown(`$(device-camera-video) **${escapeMarkdown(target.name)}** - ${details.join(" | ")}`);
        allowPath(target.path);
        const actions = [
            commandLink("$(file-media) Open File", "renpy.mediaPreview.openFile", target.path),
            commandLink("$(folder-opened) Reveal in Explorer", "renpy.mediaPreview.revealFile", target.path),
        ];
        md.appendMarkdown(`\n\n${actions.join("  |  ")}`);
        return md;
    }

    const provider: HoverProvider = {
        async provideHover(document: TextDocument, position: Position, token: CancellationToken): Promise<Hover | null> {
            const config = workspace.getConfiguration("renpy.hover");
            if (!config.get<boolean>("mediaPreview", true)) return null;

            const target = await requestMediaHover(document.uri.toString(), { line: position.line, character: position.character });
            if (!target || token.isCancellationRequested) return null;

            const maxHeight = Math.max(80, Math.min(600, config.get<number>("imagePreviewMaxHeight", 240)));

            let md: MarkdownString | null;
            if (target.kind === "image") {
                md = await renderImageHover(target, maxHeight);
            } else if (target.kind === "audio") {
                md = await renderAudioHover(target);
            } else {
                md = await renderVideoHover(target);
            }
            if (!md || token.isCancellationRequested) return null;

            const range = new Range(
                new Position(target.range.start.line, target.range.start.character),
                new Position(target.range.end.line, target.range.end.character)
            );
            return new Hover(md, range);
        },
    };

    return [
        languages.registerHoverProvider(RENPY_DOCUMENT_SELECTOR, provider),
        commands.registerCommand("renpy.mediaPreview.openFile", async (filePath: string) => {
            if (!filePath || !allowedPaths.has(path.resolve(filePath))) return;
            await commands.executeCommand("vscode.open", Uri.file(filePath), { viewColumn: ViewColumn.Active, preview: true });
        }),
        commands.registerCommand("renpy.mediaPreview.revealFile", async (filePath: string) => {
            if (!filePath || !allowedPaths.has(path.resolve(filePath))) return;
            await commands.executeCommand("revealInExplorer", Uri.file(filePath));
        }),
        workspace.onDidSaveTextDocument((document) => {
            if (isRenpyDocument(document)) clearLiveCache();
        }),
        debug.onDidTerminateDebugSession((session) => {
            unsupportedSessions.delete(session.id);
            clearLiveCache();
        }),
        new Disposable(() => {
            liveCache.clear();
            allowedPaths.clear();
            unsupportedSessions.clear();
            void previewStore.dispose();
        }),
    ];
}
