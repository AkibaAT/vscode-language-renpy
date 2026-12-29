import { AUDIO_EXT_REGEX, FONT_EXT_REGEX, IMAGE_EXT_REGEX, VIDEO_EXT_REGEX } from "./media-extensions";

export type MediaKind = "image" | "audio" | "video" | "font" | "other";

export interface UnusedFile {
    name: string;
    path: string;
    kind: MediaKind;
    hasUsedCounterpart: boolean;
}

export interface AuditIgnoreOptions {
    patterns: string[];
    ignoreConvertedSources: boolean;
}

export interface IgnoredFile {
    file: UnusedFile;
    reason: string;
}

export interface FilteredUnused {
    visible: UnusedFile[];
    ignored: IgnoredFile[];
}

export interface GlobMatcher {
    test(value: string): boolean;
}

const MAX_GLOB_LENGTH = 256;
const MAX_BRACE_EXPANSIONS = 32;

export function mediaKind(file: string): MediaKind {
    if (IMAGE_EXT_REGEX.test(file)) return "image";
    if (AUDIO_EXT_REGEX.test(file)) return "audio";
    if (VIDEO_EXT_REGEX.test(file)) return "video";
    if (FONT_EXT_REGEX.test(file)) return "font";
    return "other";
}

function matchSegment(pattern: string, text: string): boolean {
    let p = 0;
    let t = 0;
    let starP = -1;
    let starT = 0;
    while (t < text.length) {
        if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
            p++;
            t++;
        } else if (p < pattern.length && pattern[p] === "*") {
            starP = p++;
            starT = t;
        } else if (starP !== -1) {
            p = starP + 1;
            t = ++starT;
        } else {
            return false;
        }
    }
    while (p < pattern.length && pattern[p] === "*") p++;
    return p === pattern.length;
}

function matchSegments(pattern: string[], input: string[], requireTrailing: boolean): boolean {
    let p = 0;
    let i = 0;
    let starP = -1;
    let starI = 0;
    while (i < input.length) {
        if (p < pattern.length && pattern[p] === "**") {
            starP = p++;
            starI = i;
        } else if (p < pattern.length && matchSegment(pattern[p], input[i])) {
            p++;
            i++;
        } else if (starP !== -1) {
            p = starP + 1;
            i = ++starI;
        } else {
            return false;
        }
    }
    while (p < pattern.length && pattern[p] === "**" && !(requireTrailing && p === pattern.length - 1)) p++;
    return p === pattern.length;
}

function expandBraces(pattern: string): string[] | null {
    let variants = [pattern];
    while (true) {
        let expandedAny = false;
        const next: string[] = [];
        for (const variant of variants) {
            let open = -1;
            let close = -1;
            for (let i = 0; i < variant.length; i++) {
                if (variant[i] === "{") {
                    const end = variant.indexOf("}", i + 1);
                    if (end > i) {
                        const body = variant.slice(i + 1, end);
                        if (body.includes(",") && !body.includes("{")) {
                            open = i;
                            close = end;
                            break;
                        }
                    }
                }
            }
            if (open === -1) {
                next.push(variant);
                continue;
            }
            expandedAny = true;
            const prefix = variant.slice(0, open);
            const suffix = variant.slice(close + 1);
            for (const part of variant.slice(open + 1, close).split(",")) {
                next.push(`${prefix}${part}${suffix}`);
                if (next.length > MAX_BRACE_EXPANSIONS) return null;
            }
        }
        variants = next;
        if (!expandedAny) return variants;
    }
}

/** Compiles a case-insensitive glob pattern relative to `game/` supporting `*`, `?`, `**`, and `{a,b}`. */
export function compileGlob(pattern: string): GlobMatcher | null {
    const trimmed = pattern.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.length > MAX_GLOB_LENGTH) return null;
    let normalized = trimmed
        .replaceAll("\\", "/")
        .replace(/^(?:\.\/|\/)+/, "")
        .replace(/(?:\*\*\/)+/g, "**/")
        .replace(/\*{2,}/g, "**");
    if (!normalized) return null;
    if (normalized.endsWith("/")) normalized += "**";
    if (!normalized.includes("/")) normalized = `**/${normalized}`;
    const expanded = expandBraces(normalized);
    if (!expanded) return null;
    const compiled = expanded.map((variant) => {
        const clean = variant
            .replace(/(?:\*\*\/)+/g, "**/")
            .replace(/\*{2,}/g, "**")
            .toLowerCase();
        const parts = clean.split("/");
        return { parts, requireTrailing: parts.length > 1 && parts[parts.length - 1] === "**" };
    });
    return {
        test(value: string): boolean {
            const parts = value.toLowerCase().split("/");
            return compiled.some(({ parts: pat, requireTrailing }) => matchSegments(pat, parts, requireTrailing));
        },
    };
}

export function matchesIgnorePattern(file: string, pattern: string): boolean {
    const matcher = compileGlob(pattern);
    if (!matcher) return false;
    return matcher.test(file.replaceAll("\\", "/"));
}

export function filterUnused(unused: UnusedFile[], options: AuditIgnoreOptions): FilteredUnused {
    const rules = options.patterns.flatMap((pattern) => {
        const matcher = compileGlob(pattern);
        return matcher ? [{ pattern: pattern.trim(), matcher }] : [];
    });
    const visible: UnusedFile[] = [];
    const ignored: IgnoredFile[] = [];

    for (const file of unused) {
        const normalized = file.name.replaceAll("\\", "/");
        const matched = rules.find(({ matcher }) => matcher.test(normalized));
        if (matched) {
            ignored.push({ file, reason: matched.pattern });
        } else if (options.ignoreConvertedSources && file.hasUsedCounterpart) {
            ignored.push({ file, reason: "converted original" });
        } else {
            visible.push(file);
        }
    }

    return { visible, ignored };
}
