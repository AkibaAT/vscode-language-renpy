import { assetName, basename, Location, Project, Range, rangeOf, Script } from "src/analysis/project";
import { Span, UserStatement } from "src/parser/ast";
import { engineFiles } from "src/parser/grammar";
import { layeredImageTag } from "src/parser/layered-image";
import { walk } from "src/parser/walk";
import { ALL_MEDIA_EXTENSIONS, AUDIO_EXT_REGEX, IMAGE_EXT_REGEX } from "src/utilities/media-extensions";
import { MediaKind, mediaKind, UnusedFile } from "src/utilities/media-filter";

import { nameOf } from "./declarations";
import { maskComments, splitWords } from "./source-context";

export { mediaKind };
export type { MediaKind, UnusedFile };

interface FileLink extends Range {
    path: string;
    name: string;
}

interface MissingFile extends Location {
    asset: string;
}

export interface MediaReport {
    missing: MissingFile[];
    unused: UnusedFile[];
    referenced: number;
    existing: number;
}

const FILE_STRING = new RegExp(
    `(["'])((?:<[^>]*>)?)((?:[\\p{L}\\p{N}_@ ./()+&,-]|(?<=[\\p{L}\\p{N}_])'(?=[\\p{L}\\p{N}_]))+?\\.(?:${ALL_MEDIA_EXTENSIONS.join("|")}))\\1`,
    "giu"
);
const IMAGE = IMAGE_EXT_REGEX;
const AUDIO = AUDIO_EXT_REGEX;
const SOURCE_IMAGE = /\.png$/i;
const COMPRESSED_IMAGE = /\.(?:avif|webp|jpe?g)$/i;
const SOURCE_AUDIO = /\.(?:wav|flac)$/i;
const COMPRESSED_AUDIO = /\.(?:ogg|opus|mp[23])$/i;
// Assets referenced implicitly by the engine or build system.
const IMPLICIT = /(?:^(?:gui\/|_|000))|(?:(?:^|\/)(?:android-|ios-|icon\.|presplash|web-))/;

function stemKey(kind: "image" | "audio", file: string): string {
    return `${kind}:${file.replace(/\.[^/.]+$/, "").toLowerCase()}`;
}

const RESERVED_STEMS = new Set([
    "start",
    "return",
    "menu",
    "show",
    "hide",
    "scene",
    "play",
    "stop",
    "queue",
    "voice",
    "jump",
    "call",
    "label",
    "init",
    "python",
    "define",
    "default",
    "screen",
    "style",
    "image",
    "transform",
    "with",
    "pass",
    "true",
    "false",
    "none",
    "from",
    "import",
    "class",
    "else",
    "elif",
    "while",
    "break",
    "continue",
    "self",
    "store",
    "renpy",
    "config",
    "persistent",
    "text",
    "vbox",
    "hbox",
    "frame",
    "button",
    "textbutton",
    "action",
    "null",
    "window",
]);

/** Resolves a script path using Ren'Py's searchpath rules. */
export function resolveFile(project: Project, name: string): { name: string; path: string } | null {
    const clean = name.replace(/^\.?\//, "");
    const directories = new Set(["", "images/", "audio/", "fonts/", ...project.mediaDirectories("image"), ...project.mediaDirectories("audio")]);
    for (const directory of directories) {
        const path = project.files.get(directory + clean);
        if (path) return { name: directory + clean, path };
    }
    for (const directory of directories) {
        const match = project.findFile(directory + clean);
        if (match) return match;
    }
    return null;
}

export function* fileStrings(source: string): Generator<{ span: Span; name: string }> {
    for (const match of source.matchAll(FILE_STRING)) {
        const start = match.index + 1 + match[2].length;
        yield { span: { start, end: start + match[3].length }, name: match[3] };
    }
}

/** Finds the audio file that Ren'Py registers under a bare `audio.<name>`, preferring compressed formats. */
export function findNamedAudioFile(project: Project, name: string): { name: string; path: string } | null {
    const audioDirectories = project.mediaDirectories("audio");
    const target = name.toLowerCase();
    let best: { name: string; path: string } | null = null;
    for (const [file, fullPath] of project.files) {
        if (!AUDIO.test(file) || !audioDirectories.some((directory) => file.startsWith(directory))) continue;
        if (assetName(file) !== target) continue;
        if (!best || (SOURCE_AUDIO.test(best.name) && COMPRESSED_AUDIO.test(file))) {
            best = { name: file, path: fullPath };
        }
    }
    return best;
}

// True if any file exists inside an enclosing directory list.
function hasAlternative(project: Project, source: string, { start, end }: Span): boolean {
    const open = /\[[^\]\n]*$/.exec(source.slice(Math.max(0, start - 300), start));
    if (!open) return false;
    const close = source.indexOf("]", end);
    const list = source.slice(start - open[0].length, close < 0 ? end : close);
    return [...fileStrings(list)].some(({ name }) => resolveFile(project, name) !== null);
}

/** Returns document links for string literals referencing game files. */
export function fileLinks(project: Project, script: Script): FileLink[] {
    const links: FileLink[] = [];
    const masked = maskComments(script.document.source);
    for (const { span, name } of fileStrings(masked)) {
        const file = resolveFile(project, name);
        if (file) links.push({ ...rangeOf(script, 0, span), ...file });
    }
    return links;
}

/** Audits missing script references and unused media files. */
export function auditMedia(project: Project): MediaReport {
    const used = new Set<string>();
    const missing: MissingFile[] = [];
    let referenced = 0;
    const audioDirectories = project.mediaDirectories("audio");
    const isNamedAudio = (file: string) => AUDIO.test(file) && audioDirectories.some((directory) => file.startsWith(directory));
    const audio = new Map<string, string>();
    for (const file of project.files.keys()) {
        if (!isNamedAudio(file)) continue;
        const name = assetName(file);
        const existing = audio.get(name);
        if (!existing || (SOURCE_AUDIO.test(existing) && COMPRESSED_AUDIO.test(file))) audio.set(name, file);
    }
    const imageDirectories = project.mediaDirectories("image");
    const isAutoImageFile = (file: string) => IMAGE.test(file) && imageDirectories.some((directory) => file.startsWith(directory));
    const shownTags = new Set<string>();
    const layeredTags = new Set<string>();
    const allSource: string[] = [];

    for (const script of project.allScripts) {
        const { source } = script.document;
        const masked = maskComments(source);
        allSource.push(masked);
        for (const { span, name } of fileStrings(masked)) {
            referenced++;
            const file = resolveFile(project, name);
            if (file) used.add(file.name);
            else if (!project.hasArchives && !engineFiles.has(name) && !hasAlternative(project, masked, span))
                missing.push({ path: script.path, ...rangeOf(script, 0, span), asset: name });
        }
        for (const chunk of script.document.chunks) {
            const chunkText = source.slice(chunk.start, chunk.end);
            walk(chunk.statements, (node) => {
                if (node.kind !== "user") return;
                if (node.name === "layeredimage") {
                    const tag = layeredImageTag(chunkText, node.rest)?.tokens[0];
                    if (tag) layeredTags.add(tag.toLowerCase());
                    return;
                }
                const name = audioName(node, chunkText);
                if (!name) return;
                const file = audio.get(name.text.toLowerCase());
                if (file) used.add(file);
                if (file || project.lookup(`store:audio.${name.text}`).length > 0) referenced++;
            });
        }
        for (const { occurrence } of project.occurrencesIn(script)) {
            if (!occurrence.key.startsWith("image:") || occurrence.role === "definition") continue;
            shownTags.add(nameOf(occurrence.key).split(" ")[0]);
            referenced++;
        }
    }

    const isAutoUsedImage = (file: string) => {
        if (!isAutoImageFile(file)) return false;
        const name = assetName(file);
        const [tag] = name.split(/[ _]/);
        return shownTags.has(name.split(" ")[0]) || (layeredTags.has(tag) && name.startsWith(`${tag}_`));
    };
    const usedCompressedStems = new Set<string>();
    for (const file of project.files.keys()) {
        if (!used.has(file) && !isAutoUsedImage(file)) continue;
        if (COMPRESSED_IMAGE.test(file)) usedCompressedStems.add(stemKey("image", file));
        if (COMPRESSED_AUDIO.test(file)) usedCompressedStems.add(stemKey("audio", file));
    }

    const text = allSource.join("\n");
    const textLower = text.toLowerCase();
    const unused: UnusedFile[] = [];
    for (const [file, fullPath] of project.files) {
        if (used.has(file) || IMPLICIT.test(file)) continue;
        const hasUsedCounterpart =
            (SOURCE_IMAGE.test(file) && usedCompressedStems.has(stemKey("image", file))) ||
            (SOURCE_AUDIO.test(file) && usedCompressedStems.has(stemKey("audio", file)));
        if (!hasUsedCounterpart) {
            if (isAutoUsedImage(file)) continue;
            // Names built in code tend to contain the file's name.
            const stem = basename(file).replace(/\.[^.]*$/, "");
            const stemLower = stem.toLowerCase();
            if (
                stem.length >= 4 &&
                !RESERVED_STEMS.has(stemLower) &&
                textLower.includes(stemLower) &&
                new RegExp(`(?:^|[^a-zA-Z0-9_])${stem.replace(/[-\\{}*+?|^$.,[\]()#\s]/g, "\\$&")}(?:$|[^a-zA-Z0-9_])`, "i").test(text)
            )
                continue;
        }
        unused.push({ name: file, path: fullPath, kind: mediaKind(file), hasUsedCounterpart });
    }
    unused.sort((a, b) => a.name.localeCompare(b.name));
    return { missing, unused, referenced, existing: project.files.size };
}

/** Extracts the audio identifier referenced by a `play` statement. */
export function audioName(node: UserStatement, source: string): { text: string } | null {
    if (!/^(?:play|queue|voice)\b/.test(node.name)) return null;
    const words = splitWords(source, node.rest.start, node.rest.end);
    const word = node.name === "play" || node.name === "queue" ? words[1] : words[0];
    const match = word && /^(?:audio\.)?([a-z_]\w*)$/i.exec(word.text);
    return match ? { text: match[1] } : null;
}
