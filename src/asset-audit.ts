import { stat } from "node:fs/promises";

import { Uri, window, workspace } from "vscode";

import { formatBytes } from "src/utilities/format";
import { AuditIgnoreOptions, filterUnused, UnusedFile } from "src/utilities/media-filter";

import type { MediaReport } from "./server/requests";

function readAuditOptions(): AuditIgnoreOptions {
    const config = workspace.getConfiguration("renpy.audit");
    return {
        patterns: config.get<string[]>("ignoreUnused", []),
        ignoreConvertedSources: config.get<boolean>("ignoreConvertedSources", false),
    };
}

async function loadSizes(files: UnusedFile[]): Promise<Map<string, number | null>> {
    const sizes = new Map<string, number | null>();
    const concurrency = 32;
    let next = 0;
    const worker = async () => {
        while (next < files.length) {
            const file = files[next++];
            try {
                const info = await stat(file.path);
                sizes.set(file.path, info.size);
            } catch {
                sizes.set(file.path, null);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
    return sizes;
}

function fileLink(label: string, filePath: string, line?: number): string {
    const uri = Uri.file(filePath).toString().replaceAll("(", "%28").replaceAll(")", "%29");
    const target = line === undefined ? uri : `${uri}#L${line + 1}`;
    const safeLabel = label.replace(/([\\[\]])/g, "\\$1");
    return `[${safeLabel}](${target})`;
}

/** Formats an asset audit result as a Markdown report with clickable links. */
export function formatAuditReport(
    report: MediaReport,
    options: AuditIgnoreOptions,
    sizes: ReadonlyMap<string, number | null>,
    displayPath: (filePath: string) => string = (filePath) => filePath
): string {
    const { visible, ignored } = filterUnused(report.unused, options);
    const totalUnusedBytes = visible.reduce((sum, file) => sum + (sizes.get(file.path) ?? 0), 0);

    const lines: string[] = [
        "# Ren'Py Asset Audit",
        "",
        `- **Referenced:** ${report.referenced}`,
        `- **On disk:** ${report.existing}`,
        `- **Missing:** ${report.missing.length}`,
        `- **Unused:** ${visible.length}${totalUnusedBytes > 0 ? ` (${formatBytes(totalUnusedBytes)})` : ""}`,
        `- **Ignored:** ${ignored.length}`,
        "",
    ];

    if (options.ignoreConvertedSources || options.patterns.length > 0) {
        lines.push("## Ignore Rules", "");
        if (options.ignoreConvertedSources) {
            lines.push("- Ignore converted originals (`.png`/`.wav`/`.flac` with a used compressed sibling)");
        }
        for (const pattern of options.patterns) lines.push(`- \`${pattern}\``);
        lines.push("");
    }

    lines.push(`## Missing Assets (${report.missing.length})`, "");
    if (report.missing.length === 0) {
        lines.push("_None._", "");
    } else {
        for (const item of report.missing) {
            const location = `${displayPath(item.path)}:${item.start.line + 1}`;
            lines.push(`- \`${item.asset}\` — ${fileLink(location, item.path, item.start.line)}`);
        }
        lines.push("");
    }

    lines.push(`## Unused Assets (${visible.length})`, "");
    if (visible.length === 0) {
        lines.push("_None._", "");
    } else {
        for (const file of visible) {
            const size = sizes.get(file.path);
            const sizeText = size === null || size === undefined ? "" : ` (${formatBytes(size)})`;
            const note = file.hasUsedCounterpart ? " — converted original" : "";
            lines.push(`- ${fileLink(file.name, file.path)}${sizeText}${note}`);
        }
        lines.push("");
    }

    if (ignored.length > 0) {
        lines.push(`## Ignored Unused Assets (${ignored.length})`, "");
        for (const { file, reason } of ignored) {
            lines.push(`- ${fileLink(file.name, file.path)} — \`${reason}\``);
        }
        lines.push("");
    }

    return lines.join("\n");
}

/** Runs the asset audit and opens the Markdown report in an editor tab. */
export async function showAssetAudit(load: () => Promise<MediaReport | null>): Promise<void> {
    const report = await load();
    if (!report) {
        void window.showInformationMessage("No Ren'Py project is open to audit.");
        return;
    }
    const options = readAuditOptions();
    const sizes = await loadSizes(report.unused);
    const content = formatAuditReport(report, options, sizes, (filePath) => workspace.asRelativePath(filePath, false));
    const document = await workspace.openTextDocument({ content, language: "markdown" });
    await window.showTextDocument(document, { preview: true });
}
