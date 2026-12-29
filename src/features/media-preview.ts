import { Project, Range, rangeOf, Script } from "src/analysis/project";
import { ImageCommand, ImageStatement, SayStatement, Span, Statement, UserStatement } from "src/parser/ast";
import { Position } from "src/parser/document";
import { layeredImageTag, parseLayeredImage } from "src/parser/layered-image";
import { childBlocks, walk } from "src/parser/walk";
import { EXACT_QUOTED } from "src/utilities/media-extensions";

import { characterImage, contains, nameOf, valueAfter } from "./declarations";
import { audioName, fileStrings, findNamedAudioFile, mediaKind, resolveFile } from "./media";
import { isCommentedAt, maskComments, splitWords } from "./source-context";

export interface MediaFile {
    path: string;
    name: string;
}

type MediaHoverSourceKind = "show" | "scene" | "image" | "layeredimage" | "say" | "file";

export interface ImageMediaHoverTarget {
    kind: "image";
    range: Range;
    title: string;
    sourceKind: MediaHoverSourceKind;
    imageName?: string[];
    file?: MediaFile;
    note?: string;
}

export interface AudioMediaHoverTarget {
    kind: "audio";
    range: Range;
    name: string;
    path: string;
    channel?: string;
}

export interface VideoMediaHoverTarget {
    kind: "video";
    range: Range;
    name: string;
    path: string;
}

export type MediaHoverTarget = ImageMediaHoverTarget | AudioMediaHoverTarget | VideoMediaHoverTarget;

export interface ResolvedImagePreview {
    file?: MediaFile;
    note?: string;
}

const SPEAKER = /^[\p{L}_][\p{L}\p{N}_.]*$/u;

function makeImageTarget(
    range: Range,
    title: string,
    sourceKind: MediaHoverSourceKind,
    imageName: string[],
    resolved: ResolvedImagePreview
): ImageMediaHoverTarget {
    const target: ImageMediaHoverTarget = { kind: "image", range, title, sourceKind, imageName };
    if (resolved.file) target.file = resolved.file;
    if (resolved.note) target.note = resolved.note;
    return target;
}

/** Hover preview target at a position inside a script. */
export function mediaHoverAt(project: Project, script: Script, position: Position): MediaHoverTarget | null {
    const { document } = script;
    const offset = document.offsetAt(position);
    const chunkIndex = document.chunkIndexAt(offset);
    const chunk = document.chunks[chunkIndex];
    const source = document.source;

    const lineStart = offset === 0 ? 0 : source.lastIndexOf("\n", offset - 1) + 1;
    const lineEndRaw = source.indexOf("\n", offset);
    const lineEnd = lineEndRaw < 0 ? source.length : lineEndRaw;
    const lineText = source.slice(lineStart, lineEnd);
    const chunkOffset = chunk ? chunk.start : 0;
    const chunkSource = chunk ? source.slice(chunk.start, chunk.end) : "";
    const inChunkAt = offset - chunkOffset;

    for (const { span, name } of fileStrings(lineText)) {
        const absStart = lineStart + span.start;
        const absEnd = lineStart + span.end;
        if (offset < absStart - 1 || offset > absEnd + 1) continue;
        if (isCommentedAt(source, lineStart, absStart)) continue;
        const resolved = resolveFile(project, name);
        if (!resolved) continue;
        const range = rangeOf(script, 0, { start: absStart, end: absEnd });
        const kind = mediaKind(resolved.name);
        if (kind === "image") {
            return {
                kind: "image",
                range,
                title: resolved.name,
                sourceKind: "file",
                file: resolved,
            };
        }
        if (kind === "audio") {
            const channel = inferChannelForOffset(chunk?.statements ?? [], chunkSource, inChunkAt);
            const target: AudioMediaHoverTarget = { kind: "audio", range, name: resolved.name, path: resolved.path };
            if (channel) target.channel = channel;
            return target;
        }
        if (kind === "video") {
            return { kind: "video", range, name: resolved.name, path: resolved.path };
        }
    }

    if (chunk) {
        const target = statementMediaHover(project, script, chunk.start, chunkSource, chunk.statements, inChunkAt);
        if (target) return target;
    }

    for (const { found, key } of project.resolve(script.path, position)) {
        if (!key.startsWith("store:audio.")) continue;
        const audio = resolveAudioByName(project, key.slice("store:audio.".length));
        if (!audio) continue;
        return {
            kind: "audio",
            range: rangeOf(script, found.chunk.start, found.occurrence),
            name: audio.name,
            path: audio.path,
        };
    }

    return null;
}

function inferChannelForOffset(statements: Statement[], chunkSource: string, at: number): string | undefined {
    const chain = findStatementChain(statements, at);
    for (let i = chain.length - 1; i >= 0; i--) {
        const node = chain[i];
        if (node.kind === "user" && /^(?:play|queue|voice)\b/.test(node.name)) {
            return extractAudioChannel(node, chunkSource);
        }
    }
    return undefined;
}

function extractAudioChannel(node: UserStatement, chunkSource: string): string {
    const parts = node.name.split(/\s+/);
    if (parts.length >= 2) return parts[1];
    if (node.name === "voice") return "voice";
    return splitWords(chunkSource, node.rest.start, node.rest.end)[0]?.text || "audio";
}

function findStatementChain(statements: Statement[], at: number): Statement[] {
    for (const node of statements) {
        if (at < node.start || at > node.end) continue;
        for (const block of childBlocks(node)) {
            const inner = findStatementChain(block, at);
            if (inner.length > 0) return [node, ...inner];
        }
        return [node];
    }
    return [];
}

function statementMediaHover(
    project: Project,
    script: Script,
    chunkStart: number,
    chunkSource: string,
    statements: Statement[],
    at: number
): MediaHoverTarget | null {
    const chain = findStatementChain(statements, at);
    for (let depth = chain.length - 1; depth >= 0; depth--) {
        const node = chain[depth];
        if (node.kind === "show" || node.kind === "scene") {
            const target = imageCommandHover(project, script, chunkStart, chunkSource, node, at);
            if (target) return target;
        } else if (node.kind === "image") {
            const target = imageStatementHover(project, script, chunkStart, node, at);
            if (target) return target;
        } else if (node.kind === "say") {
            const target = sayStatementHover(project, script, chunkStart, chunkSource, node, at);
            if (target) return target;
        } else if (node.kind === "user") {
            if (node.name === "layeredimage") {
                const target = layeredImageHover(script, chunkStart, chunkSource, node, at);
                if (target) return target;
            } else if (/^(?:play|queue|voice)\b/.test(node.name)) {
                const target = audioStatementHover(project, script, chunkStart, chunkSource, node, at);
                if (target) return target;
            }
        }
    }
    return null;
}

function lineEndIn(source: string, start: number): number {
    const nl = source.indexOf("\n", start);
    return nl < 0 ? source.length : nl;
}

function imageCommandHover(
    project: Project,
    script: Script,
    chunkStart: number,
    chunkSource: string,
    node: ImageCommand,
    at: number
): ImageMediaHoverTarget | null {
    const headerEnd =
        node.image?.name.at(-1)?.end ??
        node.image?.expression?.end ??
        node.image?.end ??
        Math.min(lineEndIn(chunkSource, node.start), node.start + 5);
    if (at < node.start || at > headerEnd) return null;

    const range = rangeOf(script, chunkStart, { start: node.start, end: headerEnd });
    const sourceKind: MediaHoverSourceKind = node.kind === "scene" ? "scene" : "show";

    if (node.image?.expression) {
        const exprText = chunkSource.slice(node.image.expression.start, node.image.expression.end);
        const file = firstImageInExpression(project, exprText);
        if (!file) return null;
        return { kind: "image", range, title: `${node.kind} ${exprText.trim()}`, sourceKind, file };
    }

    const tokens = node.image?.name.map((part) => part.text) ?? [];
    if (tokens.length === 0) return null;
    const resolved = resolveImageForPreview(project, tokens);
    return makeImageTarget(range, `${node.kind} ${tokens.join(" ")}`, sourceKind, tokens, resolved);
}

function imageStatementHover(project: Project, script: Script, chunkStart: number, node: ImageStatement, at: number): ImageMediaHoverTarget | null {
    const last = node.name.at(-1);
    if (!last || at < node.start || at > last.end) return null;
    const tokens = node.name.map((part) => part.text);
    const resolved = resolveImageForPreview(project, tokens);
    return makeImageTarget(rangeOf(script, chunkStart, { start: node.start, end: last.end }), `image ${tokens.join(" ")}`, "image", tokens, resolved);
}

function layeredImageHover(script: Script, chunkStart: number, chunkSource: string, node: UserStatement, at: number): ImageMediaHoverTarget | null {
    const headerEnd = lineEndIn(chunkSource, node.start);
    const parsedTag = layeredImageTag(chunkSource, node.rest);
    if (!parsedTag) return null;
    const tagTokens = parsedTag.tokens;

    if (at >= node.start && at <= headerEnd) {
        return makeImageTarget(
            rangeOf(script, chunkStart, { start: node.start, end: headerEnd }),
            `layeredimage ${parsedTag.text}`,
            "layeredimage",
            tagTokens,
            {}
        );
    }

    if (node.rawBlock && contains(node.rawBlock, { start: at, end: at })) {
        const lineStart = at === 0 ? 0 : chunkSource.lastIndexOf("\n", at - 1) + 1;
        const lineEnd = lineEndIn(chunkSource, at);
        const parsed = parseLayeredImage(parsedTag.text, chunkSource, node.rawBlock);
        const entry = parsed.entries.find((item) => item.kind === "attribute" && item.nameSpan.start >= lineStart && item.nameSpan.end <= lineEnd);
        if (!entry || entry.kind !== "attribute") return null;
        return makeImageTarget(
            rangeOf(script, chunkStart, entry.nameSpan),
            `${parsedTag.text} ${entry.name}`,
            "layeredimage",
            [...tagTokens, entry.name],
            {}
        );
    }

    return null;
}

function speakerImageTag(project: Project, chunkSource: string, whoSpan: Span): string | null {
    const who = chunkSource.slice(whoSpan.start, whoSpan.end).trim();
    if (!SPEAKER.test(who)) return null;
    const key = project.canonical(`store:${who.replace(/^(?:renpy\.)?store\./, "")}`);
    return (
        project
            .lookup(key)
            .map((found) => characterImage(found))
            .find((value): value is string => Boolean(value)) ?? null
    );
}

function sayStatementHover(
    project: Project,
    script: Script,
    chunkStart: number,
    chunkSource: string,
    node: SayStatement,
    at: number
): ImageMediaHoverTarget | null {
    if (!node.who) return null;
    const who = chunkSource.slice(node.who.start, node.who.end).trim();
    if (!SPEAKER.test(who)) return null;

    const allAttrs = [...node.attributes, ...node.temporaryAttributes];
    if (allAttrs.length === 0) return null;

    const endSpan = allAttrs.at(-1)!;
    if (at < node.who.start || at > endSpan.end) return null;

    const tag = speakerImageTag(project, chunkSource, node.who);
    if (!tag) return null;

    const tokens = [...tag.trim().split(/\s+/), ...allAttrs.map((part) => part.text)];
    const resolved = resolveImageForPreview(project, tokens);
    return makeImageTarget(
        rangeOf(script, chunkStart, { start: node.who.start, end: endSpan.end }),
        `${who} ${allAttrs.map((part) => part.text).join(" ")}`,
        "say",
        tokens,
        resolved
    );
}

function audioStatementHover(
    project: Project,
    script: Script,
    chunkStart: number,
    chunkSource: string,
    node: UserStatement,
    at: number
): AudioMediaHoverTarget | null {
    const headerEnd = lineEndIn(chunkSource, node.start);
    if (at < node.start || at > headerEnd) return null;

    const channel = extractAudioChannel(node, chunkSource);
    const restText = maskComments(chunkSource.slice(node.rest.start, node.rest.end));
    for (const { name } of fileStrings(restText)) {
        const file = resolveFile(project, name);
        if (file && mediaKind(file.name) === "audio") {
            return {
                kind: "audio",
                range: rangeOf(script, chunkStart, { start: node.start, end: headerEnd }),
                name: file.name,
                path: file.path,
                channel,
            };
        }
    }

    const name = audioName(node, chunkSource);
    if (!name) return null;
    const resolved = resolveAudioByName(project, name.text);
    if (!resolved) return null;
    return {
        kind: "audio",
        range: rangeOf(script, chunkStart, { start: node.start, end: headerEnd }),
        name: resolved.name,
        path: resolved.path,
        channel,
    };
}

function resolveAudioByName(project: Project, name: string): MediaFile | null {
    for (const found of project.lookup(`store:audio.${name}`)) {
        for (const { name: fileName } of fileStrings(maskComments(valueAfter(found)))) {
            const file = resolveFile(project, fileName);
            if (file && mediaKind(file.name) === "audio") return file;
        }
    }
    return findNamedAudioFile(project, name);
}

/** Resolves an image name to a single static image file when directly backed by one. */
export function resolveImageForPreview(project: Project, tokens: string[]): ResolvedImagePreview {
    return resolveImageInternal(project, tokens, 0, new Set());
}

function resolveImageInternal(project: Project, tokens: string[], depth: number, seen: Set<string>): ResolvedImagePreview {
    if (tokens.length === 0 || depth > 4) return {};
    const positive = tokens.filter((part, index) => index === 0 || !part.startsWith("-"));
    const fullKey = positive.join(" ");
    if (seen.has(fullKey)) return {};
    seen.add(fullKey);
    try {
        const [tag, ...attrs] = positive;
        const exactImage = project.lookup(`image:${fullKey}`);
        const imageDefs = exactImage.length > 0 ? exactImage : findClosestImageDefinitions(project, tag, attrs);
        if (imageDefs.length > 0) {
            const def = imageDefs[0];
            const defResult = resolveImageDefinition(
                project,
                def.script,
                def.chunk.start,
                def.chunk.end,
                def.chunk.statements,
                def.occurrence,
                depth,
                seen
            );
            if (defResult.file) return defResult;
        }

        const auto = findBestAutoImage(project, tag, attrs);
        if (auto) return { file: auto };
        return {};
    } finally {
        seen.delete(fullKey);
    }
}

function findClosestImageDefinitions(project: Project, tag: string, attrs: string[]) {
    const candidates: { name: string; found: ReturnType<Project["lookup"]>[number] }[] = [];
    for (const [key, defs] of project.allDefinitions) {
        if (!key.startsWith("image:")) continue;
        const name = nameOf(key);
        const [candTag, ...candAttrs] = name.split(" ");
        if (candTag !== tag || !attrs.every((attr) => candAttrs.includes(attr))) continue;
        for (const found of defs) candidates.push({ name, found });
    }
    if (candidates.length === 0) return [];
    const minLen = Math.min(...candidates.map((c) => c.name.split(" ").length));
    return candidates.filter((c) => c.name.split(" ").length === minLen).map((c) => c.found);
}

function findBestAutoImage(project: Project, tag: string, attrs: string[]): MediaFile | null {
    const exactKey = [tag, ...attrs].join(" ");
    const exactPath = project.imageNames.get(exactKey);
    if (exactPath) return { name: exactKey, path: exactPath };

    const matches: { name: string; path: string; len: number }[] = [];
    for (const [imageKey, fullPath] of project.imageNames) {
        const [imgTag, ...imgAttrs] = imageKey.split(" ");
        if (imgTag !== tag || !attrs.every((attr) => imgAttrs.includes(attr))) continue;
        matches.push({ name: imageKey, path: fullPath, len: imgAttrs.length });
    }
    if (matches.length === 0) return null;
    matches.sort((a, b) => a.len - b.len || a.name.localeCompare(b.name));
    return { name: matches[0].name, path: matches[0].path };
}

function firstImageInExpression(project: Project, expr: string): MediaFile | null {
    for (const { name } of fileStrings(expr)) {
        const file = resolveFile(project, name);
        if (file && mediaKind(file.name) === "image") return file;
    }
    return null;
}

function resolveImageDefinition(
    project: Project,
    script: Script,
    chunkStart: number,
    chunkEnd: number,
    statements: Statement[],
    occurrence: Span,
    depth: number,
    seen: Set<string>
): ResolvedImagePreview {
    let foundNode: ImageStatement | null = null;
    walk(statements, (node) => {
        if (!foundNode && node.kind === "image" && node.name.length > 0 && contains(node, occurrence)) {
            foundNode = node;
        }
    });
    if (!foundNode) return {};

    const imageNode = foundNode as ImageStatement;
    const chunkSource = script.document.source.slice(chunkStart, chunkEnd);

    if (imageNode.value) {
        const expr = maskComments(chunkSource.slice(imageNode.value.start, imageNode.value.end)).trim();
        const quoted = EXACT_QUOTED.exec(expr);
        if (quoted) {
            const raw = quoted[2];
            const direct = resolveFile(project, raw);
            if (direct && mediaKind(direct.name) === "image") return { file: direct };
            if (/^[\p{L}\p{N}_ -]+$/u.test(raw.trim())) {
                return resolveImageInternal(project, raw.trim().split(/\s+/), depth + 1, seen);
            }
        }
        const first = firstImageInExpression(project, expr);
        return first ? { file: first } : {};
    }

    if (imageNode.atl) {
        const first = firstImageInExpression(project, maskComments(chunkSource.slice(imageNode.atl.start, imageNode.atl.end)));
        return first ? { file: first, note: "Animated image (first frame)" } : {};
    }

    return {};
}
