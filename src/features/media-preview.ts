import { Project, Range, rangeOf, Script } from "src/analysis/project";
import { ImageCommand, ImageStatement, SayStatement, Span, Statement, UserStatement } from "src/parser/ast";
import { Position } from "src/parser/document";
import { layeredImageTag, parseLayeredImage } from "src/parser/layered-image";
import { childBlocks, walk } from "src/parser/walk";
import { EXACT_QUOTED } from "src/utilities/media-extensions";

import { characterImage, contains, expandAutoGroups, imageNames, layeredImages, nameOf, valueAfter } from "./declarations";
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
    fallbackImageName?: string[];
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
    resolved: ResolvedImagePreview,
    fallbackImageName?: string[]
): ImageMediaHoverTarget {
    const target: ImageMediaHoverTarget = { kind: "image", range, title, sourceKind, imageName };
    if (fallbackImageName && fallbackImageName.join(" ") !== imageName.join(" ")) target.fallbackImageName = fallbackImageName;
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
        const target = statementMediaHover(project, script, chunkIndex, chunk.start, chunkSource, chunk.statements, inChunkAt);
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
    chunkIndex: number,
    chunkStart: number,
    chunkSource: string,
    statements: Statement[],
    at: number
): MediaHoverTarget | null {
    const chain = findStatementChain(statements, at);
    for (let depth = chain.length - 1; depth >= 0; depth--) {
        const node = chain[depth];
        if (node.kind === "show" || node.kind === "scene") {
            const target = imageCommandHover(project, script, chunkIndex, chunkStart, chunkSource, node, at);
            if (target) return target;
        } else if (node.kind === "image") {
            const target = imageStatementHover(project, script, chunkStart, node, at);
            if (target) return target;
        } else if (node.kind === "say") {
            const target = sayStatementHover(project, script, chunkIndex, chunkStart, chunkSource, node, at);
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

interface ShownImage {
    baseTag: string;
    attributes: string[];
}

type SceneState = Map<string, ShownImage>;

interface LayeredImageRules {
    conflicts: Map<string, Set<string>>;
    defaults: Set<string>;
}

interface ImageContextCache {
    rules: Map<string, LayeredImageRules | null>;
    staticImages: Map<string, string[][]>;
}

type ReplayResult = { reached: true; state: SceneState } | { reached: false; state: SceneState; terminates: boolean };

function createImageContextCache(): ImageContextCache {
    return { rules: new Map(), staticImages: new Map() };
}

function commandLayer(node: ImageCommand): string {
    return node.image?.layer?.text ?? node.layer?.text ?? "master";
}

function stateKey(layer: string, slot: string): string {
    return `${layer}\0${slot}`;
}

function cloneState(state: SceneState): SceneState {
    const copy: SceneState = new Map();
    for (const [key, value] of state) copy.set(key, { baseTag: value.baseTag, attributes: [...value.attributes] });
    return copy;
}

function intersectStates(states: SceneState[]): SceneState {
    if (states.length === 0) return new Map();
    if (states.length === 1) return cloneState(states[0]);
    const [first, ...rest] = states;
    const result: SceneState = new Map();
    for (const [key, entry] of first) {
        if (!rest.every((state) => state.get(key)?.baseTag === entry.baseTag)) continue;
        const common = entry.attributes.filter((attr) => rest.every((state) => state.get(key)!.attributes.includes(attr)));
        result.set(key, { baseTag: entry.baseTag, attributes: common });
    }
    return result;
}

function getLayeredImageRules(project: Project, baseTag: string, cache: ImageContextCache): LayeredImageRules | null {
    if (cache.rules.has(baseTag)) return cache.rules.get(baseTag)!;
    const defs = layeredImages(project, baseTag);
    if (defs.length === 0) {
        cache.rules.set(baseTag, null);
        return null;
    }
    const conflicts = new Map<string, Set<string>>();
    const defaults = new Set<string>();
    for (const { block, tag } of defs) {
        const parsed = parseLayeredImage(tag, block, { start: 0, end: block.length });
        expandAutoGroups(project, parsed);
        for (const group of parsed.groups.values()) {
            if (group.multiple) continue;
            for (const member of group.members) {
                let set = conflicts.get(member);
                if (!set) {
                    set = new Set<string>();
                    conflicts.set(member, set);
                }
                for (const other of group.members) set.add(other);
            }
        }
        for (const entry of parsed.entries) {
            if (entry.kind === "attribute" && entry.isDefault) defaults.add(entry.name);
        }
    }
    const rules = { conflicts, defaults };
    cache.rules.set(baseTag, rules);
    return rules;
}

function getStaticImageAttributeSets(project: Project, baseTag: string, cache: ImageContextCache): string[][] {
    const existing = cache.staticImages.get(baseTag);
    if (existing) return existing;
    const prefix = `${baseTag} `;
    const sets: string[][] = [];
    for (const name of imageNames(project)) {
        if (name === baseTag) {
            sets.push([]);
        } else if (name.startsWith(prefix)) {
            sets.push(name.slice(prefix.length).split(" "));
        }
    }
    cache.staticImages.set(baseTag, sets);
    return sets;
}

function splitImageTag(project: Project, tokens: string[], cache: ImageContextCache): { baseTag: string; tagTokens: string[]; attrs: string[] } {
    const maxPrefix = Math.min(tokens.length, 3);
    for (let len = maxPrefix; len >= 1; len--) {
        const candidate = tokens.slice(0, len).join(" ");
        if (getLayeredImageRules(project, candidate, cache) !== null) {
            return { baseTag: candidate, tagTokens: tokens.slice(0, len), attrs: tokens.slice(len) };
        }
    }
    return { baseTag: tokens[0], tagTokens: [tokens[0]], attrs: tokens.slice(1) };
}

function applyImageAttributes(project: Project, baseTag: string, priorAttrs: string[], incomingAttrs: string[], cache: ImageContextCache): string[] {
    const rules = getLayeredImageRules(project, baseTag, cache);
    if (rules) {
        let current = [...priorAttrs];
        for (const raw of incomingAttrs) {
            if (raw.startsWith("-")) {
                const name = raw.slice(1);
                if (!name) continue;
                current = current.filter((item) => item !== name && item !== raw);
                if (rules.defaults.has(name)) current.push(raw);
            } else {
                const groupMembers = rules.conflicts.get(raw);
                current = current.filter((item) => {
                    if (item === raw || item === `-${raw}`) return false;
                    if (!groupMembers) return true;
                    const bare = item.startsWith("-") ? item.slice(1) : item;
                    return !groupMembers.has(bare);
                });
                current.push(raw);
            }
        }
        return current;
    }

    const staticSets = getStaticImageAttributeSets(project, baseTag, cache);
    if (staticSets.length > 0) {
        const negated = new Set<string>();
        const required: string[] = [];
        for (const raw of incomingAttrs) {
            if (raw.startsWith("-")) {
                const name = raw.slice(1);
                if (!name) continue;
                negated.add(name);
                const idx = required.indexOf(name);
                if (idx >= 0) required.splice(idx, 1);
            } else {
                negated.delete(raw);
                const idx = required.indexOf(raw);
                if (idx >= 0) required.splice(idx, 1);
                required.push(raw);
            }
        }
        const optional = priorAttrs.filter((item) => !item.startsWith("-") && !negated.has(item) && !required.includes(item));
        const candidates = staticSets.filter((set) => required.every((req) => set.includes(req)) && [...negated].every((neg) => !set.includes(neg)));
        if (candidates.length > 0) {
            let bestKept: string[] = [];
            let bestScore = -1;
            let bestLen = Infinity;
            for (const set of candidates) {
                const kept = optional.filter((opt) => set.includes(opt));
                if (kept.length > bestScore || (kept.length === bestScore && set.length < bestLen)) {
                    bestScore = kept.length;
                    bestLen = set.length;
                    bestKept = kept;
                }
            }
            return [...bestKept, ...required];
        }
    }

    let current = [...priorAttrs];
    for (const raw of incomingAttrs) {
        if (raw.startsWith("-")) {
            const name = raw.slice(1);
            if (!name) continue;
            const hadPositive = current.includes(name);
            current = current.filter((item) => item !== name && item !== raw);
            if (!hadPositive) current.push(raw);
        } else {
            current = current.filter((item) => item !== raw && item !== `-${raw}`);
            current.push(raw);
        }
    }
    return current;
}

function applyShowToState(project: Project, state: SceneState, node: ImageCommand, clearLayer: boolean, cache: ImageContextCache): void {
    const layer = commandLayer(node);
    if (clearLayer) {
        const prefix = `${layer}\0`;
        for (const key of [...state.keys()]) {
            if (key.startsWith(prefix)) state.delete(key);
        }
    }
    if (!node.image) return;
    if (node.image.expression) {
        if (node.image.tag) state.delete(stateKey(layer, node.image.tag.text));
        return;
    }
    const tokens = node.image.name.map((part) => part.text);
    if (tokens.length === 0) return;
    const { baseTag, attrs } = splitImageTag(project, tokens, cache);
    const slot = node.image.tag?.text ?? tokens[0];
    const key = stateKey(layer, slot);
    const prior = state.get(key);
    const priorAttrs = prior && prior.baseTag === baseTag ? prior.attributes : [];
    const merged = applyImageAttributes(project, baseTag, priorAttrs, attrs, cache);
    state.set(key, { baseTag, attributes: merged });
}

function applySayToState(project: Project, chunkSource: string, state: SceneState, node: SayStatement, cache: ImageContextCache): void {
    if (!node.who || node.attributes.length === 0) return;
    const tag = speakerImageTag(project, chunkSource, node.who);
    if (!tag) return;
    const tagTokensRaw = tag.trim().split(/\s+/);
    if (tagTokensRaw.length === 0) return;
    const { baseTag, attrs: prefixAttrs } = splitImageTag(project, tagTokensRaw, cache);
    const key = stateKey("master", tagTokensRaw[0]);
    const prior = state.get(key);
    const priorAttrs = prior && prior.baseTag === baseTag ? prior.attributes : [];
    const incoming = [...prefixAttrs, ...node.attributes.map((part) => part.text)];
    const merged = applyImageAttributes(project, baseTag, priorAttrs, incoming, cache);
    state.set(key, { baseTag, attributes: merged });
}

function replayStatements(
    project: Project,
    chunkSource: string,
    statements: Statement[],
    initialState: SceneState,
    targetNode: Statement | null,
    cache: ImageContextCache
): ReplayResult {
    let current = cloneState(initialState);
    let terminated = false;

    for (const node of statements) {
        if (node === targetNode) return { reached: true, state: current };

        if (node.kind === "label") {
            if (terminated) current = new Map();
            const inner = replayStatements(project, chunkSource, node.block, current, targetNode, cache);
            if (inner.reached) return inner;
            current = inner.state;
            terminated = inner.terminates;
            continue;
        }

        if (terminated) continue;

        if (node.kind === "scene") {
            applyShowToState(project, current, node, true, cache);
        } else if (node.kind === "show") {
            applyShowToState(project, current, node, false, cache);
        } else if (node.kind === "hide") {
            const slot = node.image?.tag?.text ?? node.image?.name[0]?.text;
            if (slot) current.delete(stateKey(commandLayer(node), slot));
        } else if (node.kind === "say") {
            applySayToState(project, chunkSource, current, node, cache);
        } else if (node.kind === "jump" || node.kind === "return") {
            current = new Map();
            terminated = true;
        } else if (node.kind === "if") {
            const fallThrough: SceneState[] = [];
            for (const branch of node.branches) {
                const res = replayStatements(project, chunkSource, branch.block, current, targetNode, cache);
                if (res.reached) return res;
                if (!res.terminates) fallThrough.push(res.state);
            }
            const hasElse = node.branches.some((branch) => branch.condition === null);
            if (!hasElse) fallThrough.push(cloneState(current));
            if (fallThrough.length === 0) {
                current = new Map();
                terminated = true;
            } else {
                current = intersectStates(fallThrough);
            }
        } else if (node.kind === "menu") {
            if (node.say) {
                if (node.say === targetNode) return { reached: true, state: current };
                applySayToState(project, chunkSource, current, node.say, cache);
            }
            const fallThrough: SceneState[] = [];
            let hasItemBlock = false;
            for (const item of node.items) {
                if (!item.block) continue;
                hasItemBlock = true;
                const res = replayStatements(project, chunkSource, item.block, current, targetNode, cache);
                if (res.reached) return res;
                if (!res.terminates) fallThrough.push(res.state);
            }
            if (hasItemBlock) {
                if (fallThrough.length === 0) {
                    current = new Map();
                    terminated = true;
                } else {
                    current = intersectStates(fallThrough);
                }
            }
        } else if (node.kind === "while") {
            const res = replayStatements(project, chunkSource, node.block, current, targetNode, cache);
            if (res.reached) return res;
            if (!res.terminates) current = intersectStates([current, res.state]);
        } else if (node.kind === "error" || node.kind === "translate" || (node.kind === "user" && node.block.length > 0)) {
            const res = replayStatements(project, chunkSource, node.block, current, targetNode, cache);
            if (res.reached) return res;
            current = res.state;
            terminated = res.terminates;
        }
    }

    return { reached: false, state: current, terminates: terminated };
}

function sceneStateBefore(project: Project, script: Script, targetChunkIndex: number, targetNode: Statement, cache: ImageContextCache): SceneState {
    const { chunks, source } = script.document;
    let state: SceneState = new Map();
    let terminated = false;

    for (let i = 0; i <= targetChunkIndex; i++) {
        const chunk = chunks[i];
        const firstKind = chunk.statements[0]?.kind;
        if (i < targetChunkIndex && firstKind !== undefined) {
            if (
                firstKind === "init" ||
                firstKind === "define" ||
                firstKind === "default" ||
                firstKind === "image" ||
                firstKind === "transform" ||
                firstKind === "style" ||
                firstKind === "screen" ||
                firstKind === "translate" ||
                firstKind === "translate strings"
            ) {
                continue;
            }
            if (firstKind === "label" && terminated) {
                state = new Map();
                terminated = false;
            }
        } else if (firstKind === "label" && terminated) {
            state = new Map();
        }

        if (terminated && i < targetChunkIndex) continue;

        const chunkSource = source.slice(chunk.start, chunk.end);
        const res = replayStatements(project, chunkSource, chunk.statements, state, i === targetChunkIndex ? targetNode : null, cache);
        if (res.reached) return res.state;
        state = res.state;
        terminated = res.terminates;
    }

    return state;
}

function imageCommandHover(
    project: Project,
    script: Script,
    chunkIndex: number,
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

    let effectiveTokens = tokens;
    if (node.kind === "show") {
        const cache = createImageContextCache();
        const priorState = sceneStateBefore(project, script, chunkIndex, node, cache);
        const { baseTag, tagTokens, attrs } = splitImageTag(project, tokens, cache);
        const slot = node.image?.tag?.text ?? tokens[0];
        const prior = priorState.get(stateKey(commandLayer(node), slot));
        if (prior && prior.baseTag === baseTag && prior.attributes.length > 0) {
            const merged = applyImageAttributes(project, baseTag, prior.attributes, attrs, cache);
            effectiveTokens = [...tagTokens, ...merged];
        }
    }

    let resolved = resolveImageForPreview(project, effectiveTokens);
    if (!resolved.file && effectiveTokens.join(" ") !== tokens.join(" ")) {
        resolved = resolveImageForPreview(project, tokens);
    }
    return makeImageTarget(range, `${node.kind} ${tokens.join(" ")}`, sourceKind, effectiveTokens, resolved, tokens);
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
    chunkIndex: number,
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

    const tagTokensRaw = tag.trim().split(/\s+/);
    const localTokens = [...tagTokensRaw, ...allAttrs.map((part) => part.text)];

    const cache = createImageContextCache();
    const priorState = sceneStateBefore(project, script, chunkIndex, node, cache);
    const { baseTag, tagTokens, attrs: prefixAttrs } = splitImageTag(project, tagTokensRaw, cache);
    const prior = priorState.get(stateKey("master", tagTokensRaw[0]));
    const priorAttrs = prior && prior.baseTag === baseTag ? prior.attributes : [];

    const afterSticky = applyImageAttributes(project, baseTag, priorAttrs, [...prefixAttrs, ...node.attributes.map((part) => part.text)], cache);
    const mergedAttrs =
        node.temporaryAttributes.length > 0
            ? applyImageAttributes(
                  project,
                  baseTag,
                  afterSticky,
                  node.temporaryAttributes.map((part) => part.text),
                  cache
              )
            : afterSticky;
    const effectiveTokens = [...tagTokens, ...mergedAttrs];

    let resolved = resolveImageForPreview(project, effectiveTokens);
    if (!resolved.file && effectiveTokens.join(" ") !== localTokens.join(" ")) {
        resolved = resolveImageForPreview(project, localTokens);
    }
    return makeImageTarget(
        rangeOf(script, chunkStart, { start: node.who.start, end: endSpan.end }),
        `${who} ${allAttrs.map((part) => part.text).join(" ")}`,
        "say",
        effectiveTokens,
        resolved,
        localTokens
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
