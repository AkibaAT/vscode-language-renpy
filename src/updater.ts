import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { commands, Disposable, env, ExtensionContext, ExtensionMode, LogLevel, ProgressLocation, Uri, window, workspace } from "vscode";

import { errorMessage } from "src/utilities/format";

import { logMessage } from "./logger";

export const RELEASES_API_URL = "https://api.github.com/repos/AkibaAT/vscode-language-renpy/releases/latest";
const EXPECTED_DOWNLOAD_PREFIX = "https://github.com/AkibaAT/vscode-language-renpy/releases/download/";
const EXPECTED_RELEASE_URL_PREFIX = "https://github.com/AkibaAT/vscode-language-renpy/releases/";
const ASSET_NAME = "language-renpy-okapy.vsix";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INITIAL_CHECK_DELAY_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_VSIX_BYTES = 50 * 1024 * 1024;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const LAST_CHECK_KEY = "renpy.updates.lastCheckAt";
const SKIPPED_VERSION_KEY = "renpy.updates.skippedVersion";
const INSTALLED_VERSION_KEY = "renpy.updates.installedVersion";

export type UpdateMode = "auto" | "notify" | "off";

export interface ParsedSemver {
    major: number;
    minor: number;
    patch: number;
    prerelease: string[];
}

export interface ReleaseInfo {
    tagName: string;
    version: string;
    downloadUrl: string;
    releaseUrl: string;
    sha256: string | null;
    size: number | null;
}

interface RawReleaseAsset {
    name?: unknown;
    browser_download_url?: unknown;
    digest?: unknown;
    size?: unknown;
}

interface RawRelease {
    tag_name?: unknown;
    html_url?: unknown;
    draft?: unknown;
    prerelease?: unknown;
    assets?: unknown;
}

/** Parses a semantic version such as `1.2.3`, `v1.2.3`, or `1.2.3-beta.1`. */
export function parseSemver(raw: string): ParsedSemver | null {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw.trim());
    if (!match) return null;
    const prerelease = match[4] ? match[4].split(".") : [];
    if (prerelease.some((id) => id.length === 0)) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease,
    };
}

/** Compares two parsed semantic versions according to SemVer 2.0.0 precedence. */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
    if (a.major !== b.major) return a.major - b.major;
    if (a.minor !== b.minor) return a.minor - b.minor;
    if (a.patch !== b.patch) return a.patch - b.patch;
    if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
    if (a.prerelease.length === 0) return 1;
    if (b.prerelease.length === 0) return -1;
    const len = Math.max(a.prerelease.length, b.prerelease.length);
    for (let i = 0; i < len; i++) {
        const ai = a.prerelease[i];
        const bi = b.prerelease[i];
        if (ai === undefined) return -1;
        if (bi === undefined) return 1;
        if (ai === bi) continue;
        const aNum = /^\d+$/.test(ai);
        const bNum = /^\d+$/.test(bi);
        if (aNum && bNum) return Number(ai) - Number(bi);
        if (aNum !== bNum) return aNum ? -1 : 1;
        return ai < bi ? -1 : 1;
    }
    return 0;
}

/** Returns true when `candidate` is a valid semver strictly newer than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
    const parsedCandidate = parseSemver(candidate);
    const parsedCurrent = parseSemver(current);
    if (!parsedCandidate || !parsedCurrent) return false;
    return compareSemver(parsedCandidate, parsedCurrent) > 0;
}

/** Returns true when a final (post-redirect) download URL stays on HTTPS GitHub release hosts. */
export function isAllowedDownloadUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "https:") return false;
        const host = parsed.hostname.toLowerCase();
        return host === "github.com" || host === "githubusercontent.com" || host.endsWith(".githubusercontent.com");
    } catch {
        return false;
    }
}

/** Validates and extracts release metadata from a GitHub Releases API response. */
export function parseLatestRelease(payload: unknown): ReleaseInfo | null {
    if (!payload || typeof payload !== "object") return null;
    const release = payload as RawRelease;
    if (release.draft === true || release.prerelease === true) return null;
    if (typeof release.tag_name !== "string") return null;

    const parsedVersion = parseSemver(release.tag_name);
    if (!parsedVersion || parsedVersion.prerelease.length > 0) return null;
    const version = `${parsedVersion.major}.${parsedVersion.minor}.${parsedVersion.patch}`;

    if (!Array.isArray(release.assets)) return null;
    const asset = release.assets.find((entry): entry is RawReleaseAsset =>
        Boolean(entry && typeof entry === "object" && (entry as RawReleaseAsset).name === ASSET_NAME)
    );
    if (!asset || typeof asset.browser_download_url !== "string") return null;
    if (!asset.browser_download_url.startsWith(EXPECTED_DOWNLOAD_PREFIX) || !isAllowedDownloadUrl(asset.browser_download_url)) {
        return null;
    }

    let size: number | null = null;
    if (typeof asset.size === "number") {
        if (!Number.isFinite(asset.size) || asset.size <= 0 || asset.size > MAX_VSIX_BYTES) return null;
        size = asset.size;
    }

    let sha256: string | null = null;
    if (typeof asset.digest === "string") {
        const digestMatch = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest.trim());
        if (digestMatch) sha256 = digestMatch[1].toLowerCase();
    }

    const releaseUrl =
        typeof release.html_url === "string" && release.html_url.startsWith(EXPECTED_RELEASE_URL_PREFIX)
            ? release.html_url
            : `${EXPECTED_RELEASE_URL_PREFIX}tag/${encodeURIComponent(release.tag_name)}`;

    return {
        tagName: release.tag_name,
        version,
        downloadUrl: asset.browser_download_url,
        releaseUrl,
        sha256,
        size,
    };
}

/** Verifies downloaded VSIX bytes (non-empty ZIP archive and optional SHA-256 digest). */
export function verifyVsixBytes(bytes: Buffer, expectedSha256: string | null): void {
    if (bytes.length < ZIP_MAGIC.length || !bytes.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC)) {
        throw new Error("Downloaded update is not a valid VSIX archive.");
    }
    if (expectedSha256) {
        const actual = createHash("sha256").update(bytes).digest("hex");
        if (actual !== expectedSha256.toLowerCase()) {
            throw new Error("Downloaded update failed SHA-256 checksum verification.");
        }
    }
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<Buffer> {
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw new Error(`Update package exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB size limit.`);
    }
    if (!response.body) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > maxBytes) {
            throw new Error(`Update package exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB size limit.`);
        }
        return bytes;
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new Error(`Update package exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB size limit.`);
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
}

async function fetchLatestRelease(currentVersion: string): Promise<{ release: ReleaseInfo | null; httpStatus: number }> {
    const response = await fetch(RELEASES_API_URL, {
        headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": `language-renpy-okapy/${currentVersion}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`GitHub Releases API returned HTTP ${response.status}.`);
    }
    const payload = (await response.json()) as unknown;
    return { release: parseLatestRelease(payload), httpStatus: response.status };
}

async function downloadVsix(release: ReleaseInfo, currentVersion: string): Promise<{ tempDir: string; vsixPath: string }> {
    const response = await fetch(release.downloadUrl, {
        headers: {
            Accept: "application/octet-stream",
            "User-Agent": `language-renpy-okapy/${currentVersion}`,
        },
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Failed to download VSIX (HTTP ${response.status}).`);
    }
    if (response.url && !isAllowedDownloadUrl(response.url)) {
        throw new Error("Blocked redirect to an untrusted download host.");
    }

    const bytes = await readBoundedResponse(response, MAX_VSIX_BYTES);
    verifyVsixBytes(bytes, release.sha256);

    const tempDir = await mkdtemp(path.join(os.tmpdir(), "okapy-update-"));
    try {
        const vsixPath = path.join(tempDir, `language-renpy-okapy-${release.version}.vsix`);
        await writeFile(vsixPath, bytes);
        return { tempDir, vsixPath };
    } catch (error) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
    }
}

function getUpdateMode(): UpdateMode {
    const raw = workspace.getConfiguration("renpy.updates").get<string>("mode", "auto");
    return raw === "notify" || raw === "off" ? raw : "auto";
}

function extensionVersion(context: ExtensionContext): string {
    const pkg = context.extension.packageJSON as { version?: unknown } | undefined;
    return typeof pkg?.version === "string" ? pkg.version : "0.0.0";
}

/** Registers the self-updater command and background update check against GitHub Releases. */
export function registerUpdater(context: ExtensionContext): Disposable[] {
    const currentVersion = extensionVersion(context);
    let busy = false;
    let disposed = false;

    const pendingInstalled = context.globalState.get<string>(INSTALLED_VERSION_KEY);
    if (pendingInstalled && !isNewerVersion(pendingInstalled, currentVersion)) {
        void context.globalState.update(INSTALLED_VERSION_KEY, undefined);
    }

    async function promptReload(release: ReleaseInfo): Promise<void> {
        if (disposed) return;
        const choice = await window.showInformationMessage(
            `Ren'Py Language (Oka'Py) was updated to v${release.version}. Reload VS Code to activate the new version.`,
            "Reload Window",
            "Release Notes"
        );
        if (choice === "Reload Window") {
            await commands.executeCommand("workbench.action.reloadWindow");
        } else if (choice === "Release Notes") {
            await env.openExternal(Uri.parse(release.releaseUrl));
        }
    }

    async function installRelease(release: ReleaseInfo, showProgress: boolean): Promise<void> {
        if (busy || disposed) return;
        busy = true;
        try {
            const runInstall = async () => {
                logMessage(LogLevel.Info, `Downloading Oka'Py extension v${release.version} from ${release.downloadUrl}`);
                const { tempDir, vsixPath } = await downloadVsix(release, currentVersion);
                try {
                    await commands.executeCommand("workbench.extensions.installExtension", Uri.file(vsixPath));
                } finally {
                    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
                }
                await context.globalState.update(INSTALLED_VERSION_KEY, release.version);
                await context.globalState.update(SKIPPED_VERSION_KEY, undefined);
                logMessage(LogLevel.Info, `Installed Oka'Py extension v${release.version}.`);
            };

            if (showProgress) {
                await window.withProgress(
                    {
                        location: ProgressLocation.Notification,
                        title: `Installing Ren'Py Language (Oka'Py) v${release.version}...`,
                    },
                    runInstall
                );
            } else {
                await runInstall();
            }
        } finally {
            busy = false;
        }
        void promptReload(release);
    }

    async function promptAvailable(release: ReleaseInfo, allowSkip: boolean): Promise<void> {
        if (disposed) return;
        const actions = allowSkip ? ["Install Update", "Release Notes", "Skip This Version"] : ["Install Update", "Release Notes"];
        const choice = await window.showInformationMessage(
            `Ren'Py Language (Oka'Py) v${release.version} is available (currently v${currentVersion}).`,
            ...actions
        );
        if (choice === "Install Update") {
            try {
                await installRelease(release, true);
            } catch (error) {
                logMessage(LogLevel.Error, `Failed to install update v${release.version}: ${errorMessage(error)}`);
                void window.showErrorMessage(`Failed to install Ren'Py Language (Oka'Py) v${release.version}: ${errorMessage(error)}`);
            }
        } else if (choice === "Release Notes") {
            await env.openExternal(Uri.parse(release.releaseUrl));
        } else if (choice === "Skip This Version") {
            await context.globalState.update(SKIPPED_VERSION_KEY, release.version);
        }
    }

    async function checkForUpdates(manual: boolean): Promise<void> {
        if (busy || disposed) return;
        const mode = getUpdateMode();
        if (!manual && mode === "off") return;

        if (!manual) {
            const lastCheckAt = context.globalState.get<number>(LAST_CHECK_KEY, 0);
            if (Date.now() - lastCheckAt < CHECK_INTERVAL_MS) return;
        }

        busy = true;
        let release: ReleaseInfo | null;
        try {
            const check = async (): Promise<ReleaseInfo | null> => {
                const { release: latest } = await fetchLatestRelease(currentVersion);
                await context.globalState.update(LAST_CHECK_KEY, Date.now());
                return latest;
            };

            release = manual
                ? await window.withProgress(
                      {
                          location: ProgressLocation.Notification,
                          title: "Checking for Ren'Py Language (Oka'Py) updates...",
                      },
                      check
                  )
                : await check();
        } catch (error) {
            const detail = errorMessage(error);
            logMessage(LogLevel.Warning, `Update check failed: ${detail}`);
            if (manual) {
                void window.showErrorMessage(`Failed to check for Ren'Py Language (Oka'Py) updates: ${detail}`);
            }
            return;
        } finally {
            busy = false;
        }

        if (disposed) return;
        if (!release || !isNewerVersion(release.version, currentVersion)) {
            if (manual) {
                void window.showInformationMessage(`Ren'Py Language (Oka'Py) v${currentVersion} is up to date.`);
            }
            return;
        }

        const alreadyInstalled = context.globalState.get<string>(INSTALLED_VERSION_KEY);
        if (alreadyInstalled === release.version) {
            if (manual) void promptReload(release);
            return;
        }

        if (manual) {
            void promptAvailable(release, false);
            return;
        }

        const skippedVersion = context.globalState.get<string>(SKIPPED_VERSION_KEY);
        if (skippedVersion === release.version) return;

        if (mode === "auto") {
            try {
                await installRelease(release, false);
            } catch (error) {
                logMessage(LogLevel.Warning, `Automatic update to v${release.version} failed: ${errorMessage(error)}`);
            }
        } else {
            void promptAvailable(release, true);
        }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (context.extensionMode === ExtensionMode.Production && getUpdateMode() !== "off") {
        timer = setTimeout(() => {
            timer = undefined;
            void checkForUpdates(false);
        }, INITIAL_CHECK_DELAY_MS);
    }

    return [
        commands.registerCommand("renpy.checkForUpdates", () => checkForUpdates(true)),
        new Disposable(() => {
            disposed = true;
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
        }),
    ];
}
