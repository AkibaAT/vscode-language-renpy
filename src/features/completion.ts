import { namingArgument, StringTarget } from "src/analysis/name-strings";
import { LocalScope, SymbolKind } from "src/analysis/occurrence";
import { assetName, Project, Script } from "src/analysis/project";
import { Position } from "src/parser/document";
import {
    atlPropertySince,
    displayablePropertySince,
    displayableSince,
    stylePropertySince,
    SYNTAX_SINCE,
    textTagSince,
} from "src/parser/engine-additions";
import {
    atlProperties,
    atlWarpers,
    engineDisplayable,
    engineDisplayableNames,
    engineNames,
    screenKeywords,
    styleProperties,
} from "src/parser/grammar";
import { ENGINE_NAMESPACES, PYTHON_BUILTINS, PYTHON_KEYWORDS as PYTHON_KEYWORD_SET } from "src/parser/python/constants";
import { StatementArgument } from "src/parser/statement-syntax";
import { walk } from "src/parser/walk";
import { AUDIO_EXT_REGEX, FONT_EXT_REGEX, IMAGE_EXT_REGEX, VIDEO_EXT_REGEX } from "src/utilities/media-extensions";

import { characterImage, decoratorsOf, imageAttributes, imageNames, kindOf, layeredImages, nameOf, parametersOf } from "./declarations";
import { EngineEntry, engineEntry, engineMembers, engineModules, engineTransforms, engineTransitions, valuesFor } from "./engine-reference";
import { parameterNames } from "./signature";
import { blockLanguage, enclosingHeaders, OpenString, scanOpen, splitWords, Word } from "./source-context";
import { argumentStore, statementSlot, storeMembers } from "./statement-arguments";

export type CompletionKind = SymbolKind | "attribute" | "file" | "keyword" | "method" | "module" | "property" | "value";

interface Completion {
    label: string;
    kind: CompletionKind;
    detail?: string | undefined;
    /** Set when the engine's documentation describes it. */
    engineName?: string;
    /** Lower ranks are listed first. */
    rank?: number;
}

interface CompletionList {
    /** Start offset of the replacement span. */
    start: number;
    items: Completion[];
}

export interface CompletionOptions {
    showAutomaticImages?: boolean;
}

const SCRIPT_KEYWORDS = (
    "call camera default define elif else hide if image init jump label menu pass python return rpy scene screen show " +
    "style testcase transform translate while with"
).split(" ");
const SCREEN_KEYWORDS = "at default else elif for has if on pass python showif transclude use break continue".split(" ");
const ATL_KEYWORDS =
    "animation block choice circles clockwise contains counterclockwise event function inherit on parallel pass pause repeat time warp".split(" ");
const PYTHON_KEYWORDS = [...PYTHON_KEYWORD_SET];
const PYTHON_NAMES = [...PYTHON_BUILTINS].filter((name) => /^[a-z]/.test(name));
const ENGINE_STORES = [...ENGINE_NAMESPACES];
const LAYERS = ["master", "transient", "screens", "overlay", "bottom", "top"];
const TEXT_TAGS =
    "a alpha alt art b clear color cps done fast font i image k noalt nw outlinecolor p plain rb rt s shader size space u vspace w feature axis instance".split(
        " "
    );
const CHANNELS = ["music", "sound", "voice", "audio"];
const IMAGE_PROPERTY = /^(?:\w+_)?(?:background|foreground|idle|hover|insensitive|selected|ground|auto|add|thumb|bar|child|cursor)$/;
const AUDIO_FILE = AUDIO_EXT_REGEX;
const IMAGE_FILE = IMAGE_EXT_REGEX;
const VIDEO_FILE = VIDEO_EXT_REGEX;
const DISPLAYABLE_FILE = new RegExp(`(?:${IMAGE_FILE.source}|${VIDEO_FILE.source})`, "i");
const FONT_FILE = FONT_EXT_REGEX;

export function complete(project: Project, script: Script, position: Position, options: CompletionOptions = {}): CompletionList | null {
    return new Completer(project, script, script.document.offsetAt(position), options.showAutomaticImages ?? true).run();
}

class Completer {
    private readonly source: string;
    private readonly chunkStart: number;
    private readonly lineStart: number;
    private readonly headers: string[];
    // The statement up to the cursor, without its indentation.
    private readonly head: string;
    private readonly headStart: number;

    constructor(
        private readonly project: Project,
        private readonly script: Script,
        private readonly offset: number,
        private readonly showAutomaticImages = true
    ) {
        const { document } = script;
        this.source = document.source;
        const chunk = document.chunks[document.chunkIndexAt(offset)];
        this.lineStart = this.source.lastIndexOf("\n", offset - 1) + 1;
        this.chunkStart = Math.min(chunk?.start ?? 0, this.lineStart);
        const line = this.source.slice(this.lineStart, offset);
        this.head = line.trimStart();
        this.headStart = offset - this.head.length;
        this.headers = enclosingHeaders(this.source, this.lineStart, this.headStart - this.lineStart);
    }

    run(): CompletionList | null {
        const state = scanOpen(this.source, this.chunkStart, this.offset);
        if (state.isComment) return null;
        const bracket = state.brackets[state.brackets.length - 1];
        if (state.string) return this.string(state.string, bracket);

        const language = this.script.document.isPython && !isInsideRenpyBlock(this.source, this.offset) ? "python" : blockLanguage(this.headers);
        if (bracket) {
            const callee = this.source[bracket.offset] === "(" ? this.calleeBefore(bracket.offset) : null;
            const keywords = callee && !this.endsInPath() ? this.keywordArguments(callee, bracket.offset) : [];
            return this.expression(bracket.keyword ? [] : keywords);
        }
        if (language === "python") return this.python();
        if (/^(?:\$|return\b|(?:el)?if\b|while\b)/.test(this.head)) return /^\$?\w*$/.test(this.head) ? this.statement(language) : this.expression();
        return this.statement(language);
    }

    private statement(language: ReturnType<typeof blockLanguage>): CompletionList | null {
        switch (language) {
            case "script":
                return this.scriptStatement();
            case "screen":
                return this.screenStatement();
            case "atl":
                return this.atlStatement();
            case "style":
                return this.styleProperty();
            default:
                return null;
        }
    }

    private list(items: Iterable<Completion>, start = this.wordStart()): CompletionList {
        const seen = new Set<string>();
        return { start, items: [...items].filter(({ label }) => !seen.has(label) && seen.add(label)) };
    }

    private wordStart(pattern = /[\p{L}\p{N}_]*$/u): number {
        return this.offset - pattern.exec(this.source.slice(this.lineStart, this.offset))![0].length;
    }

    private endsInPath(): boolean {
        return /\.[\p{L}\p{N}_]*$/u.test(this.head);
    }

    private scriptStatement(): CompletionList | null {
        const { head, project } = this;
        if (/^[\p{L}\p{N}_]*$/u.test(head)) return this.list([...this.statementWords(), ...this.characters()]);
        if (/\.[\p{L}\p{N}_]*$/u.test(head) && /^[\p{L}\p{N}_.]+$/u.test(head)) return this.expression();

        const words = this.wordsBefore();
        const [first, second] = words.map(({ text }) => text);
        if (/^(?:jump|call)\s+expression\s/.test(head)) return this.expression();
        if (/^(?:show|call|hide)\s+screen\s+[\p{L}\p{N}_]*$/u.test(head)) return this.list(this.names("screen"));
        if (/^jump\s+[\p{L}\p{N}_.]*$/u.test(head)) return this.labels([keyword("expression")]);
        if (/^call\s+[\p{L}\p{N}_.]*$/u.test(head)) return this.labels([keyword("expression"), keyword("screen")]);
        if (/^(?:show|scene|hide)$/.test(first) && second !== "screen") return this.imageClause(words.slice(1));
        if (/^(?:play|queue|stop|voice)$/.test(first)) return this.audioStatement(words);
        if (first === "with") return this.transitions();
        if (first === "style") return this.styleHeader(words);
        if (/^(?:define|default)\s+[\p{L}\p{N}_]+\.[\p{L}\p{N}_.]*$/u.test(head)) return this.expression();
        if (/^(?:define|default|image|transform)\b[^=]*=/.test(head)) return this.expression();
        if (/^(?:define|default|image|transform|label|screen|init|python|menu|translate|rpy|testcase|layeredimage|camera)$/.test(first)) return null;

        const slot = statementSlot(project, words);
        if (slot) return this.statementArgument(slot.awaiting, slot);
        if (/["'`]\s+(?:\([^)]*\)\s+)?if\s/.test(head)) return this.expression();
        if (/["'`]\s+with\s+\w*$/.test(head)) return this.transitions();
        return this.sayAttributes(words);
    }

    private statementWords(): Completion[] {
        const registered = [...this.project.registry.statements].map(({ name, syntax }) => ({
            ...keyword(name),
            detail: syntax?.summary || undefined,
        }));
        const extra = this.isAvailable(SYNTAX_SINCE.testsuite) ? ["testsuite"] : [];
        return [...registered, ...[...SCRIPT_KEYWORDS, ...extra].map(keyword)];
    }

    private characters(): Completion[] {
        return this.stores(({ kind }) => kind === "character").map((item) => ({ ...item, rank: 0 }));
    }

    private statementArgument(awaiting: StatementArgument | null, slot: NonNullable<ReturnType<typeof statementSlot>>): CompletionList {
        const { project } = this;
        const next = awaiting ?? slot.syntax.positional[slot.positional];
        const store = next && argumentStore(project, next);
        const start = this.wordStart(/[\p{L}\p{N}_.]*$/u);
        if (store) {
            const items = storeMembers(project, store).map((label): Completion => ({ label, kind: "value", detail: next.documentation, rank: 0 }));
            return this.list(items, start);
        }
        if (awaiting && (awaiting.name === "with" || awaiting.name === "onlayer"))
            return awaiting.name === "with" ? this.transitions() : this.layers();
        const values = awaiting ? valuesFor(awaiting.name).map((label): Completion => ({ label, kind: "value", rank: 0 })) : [];
        if (next) {
            const expression = this.expression();
            return { start: expression.start, items: [...values, ...expression.items] };
        }
        return this.list(this.unusedKeywords(slot));
    }

    private unusedKeywords({ syntax, used }: NonNullable<ReturnType<typeof statementSlot>>): Completion[] {
        return syntax.keywords
            .filter(({ name }) => !used.has(name))
            .map(({ name, documentation }): Completion => ({ label: name, kind: "keyword", detail: documentation || undefined, rank: 0 }));
    }

    private audioStatement(words: Word[]): CompletionList {
        const [statement, ...rest] = words;
        const needsChannel = statement.text !== "voice";
        if (needsChannel && rest.length === 0) return this.list(CHANNELS.map((label) => ({ label, kind: "value" })));
        const slot = statementSlot(this.project, words)!;
        if (slot.awaiting) return this.statementArgument(slot.awaiting, slot);
        const isNamed = statement.text === "stop" || rest.length > (needsChannel ? 1 : 0);
        if (isNamed) return this.list(this.unusedKeywords(slot));

        const audioDirectories = this.project.mediaDirectories("audio");
        const files = [...this.project.files.keys()].filter(
            (file) => AUDIO_FILE.test(file) && audioDirectories.some((directory) => file.startsWith(directory))
        );
        const names = files.map((file): Completion => ({ label: assetName(file), kind: "file", detail: file, rank: 0 }));
        const defined = this.storeNames("audio").map((item): Completion => ({ ...item, rank: 0 }));
        const expression = this.expression();
        const usable = names.filter(({ label }) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(label));
        return { start: expression.start, items: this.endsInPath() ? expression.items : [...usable, ...defined, ...expression.items] };
    }

    private sayAttributes(words: Word[]): CompletionList | null {
        const [who, ...given] = words.map(({ text }) => text);
        if (!who || !/^[\w.]+$/.test(who) || given.some((word) => !/^[\w@-]+$/.test(word))) return null;
        const [character] = this.project.lookup(this.project.canonical(`store:${who}`));
        const image = character && characterImage(character);
        const tag = image ?? (character ? null : who);
        if (!tag) return null;
        const [name, ...attributes] = tag.split(" ");
        const items = imageAttributes(this.project, name, [...attributes, ...given.filter((word) => word !== "@" && !word.startsWith("-"))]);
        return this.list([...items].map((label) => ({ label, kind: "attribute" })));
    }

    private imageClause(words: Word[]): CompletionList | null {
        const { project } = this;
        const clause = /(?:^|\s)(at|with|as|behind|onlayer|zorder|expression)\s+(?:[^\s,]+,\s*)*[^\s,]*$/.exec(this.head)?.[1];
        if (clause === "at") return this.transforms();
        if (clause === "with") return this.transitions();
        if (clause === "onlayer") return this.layers();
        if (clause === "zorder" || clause === "expression") return this.expression();
        if (clause === "as" || clause === "behind") return this.list(this.imageTags());

        const names = words.map(({ text }) => text);
        const isAfterClause = names.some((name) => /^(?:at|with|as|behind|onlayer|zorder|expression)$/.test(name));
        const clauses = ["at", "with", "as", "behind", "onlayer", "zorder"].map(keyword);
        if (isAfterClause) return this.list(clauses);
        if (names.length > 0) {
            const attributes = imageAttributes(project, names[0], names.slice(1));
            return this.list([...[...attributes].map((label): Completion => ({ label, kind: "attribute", rank: 0 })), ...clauses]);
        }
        const images = [...imageNames(project, this.showAutomaticImages)].map((label): Completion => ({
            label,
            kind: "image",
            detail: project.imageNames.get(label) && "file",
        }));
        return this.list([...images, ...this.imageTags(), ...(this.head.startsWith("hide") ? [] : ["expression", "screen"].map(keyword))]);
    }

    private imageTags(): Completion[] {
        const layered = [...this.project.allDefinitions.keys()].filter((key) => key.startsWith("image:") && !key.includes(" ")).map(nameOf);
        const tags = [...imageNames(this.project, this.showAutomaticImages)].map((name) => name.split(" ")[0]);
        return [...new Set([...layered, ...tags])].map((label) => ({
            label,
            kind: "image",
            detail: layered.includes(label) && layeredImages(this.project, label).length > 0 ? "layeredimage" : undefined,
        }));
    }

    private screenStatement(): CompletionList | null {
        const { head } = this;
        const owner = this.enclosingDisplayable();
        if (/^\w*$/.test(head)) {
            const engine = engineDisplayableNames().filter((name) => this.isAvailable(displayableSince(name)));
            const own = [...engine, ...this.project.registry.gameDisplayables].filter((name) => !name.startsWith("_"));
            const displayables = own.map((label): Completion => ({ label, kind: "class", rank: 0 }));
            return this.list([...displayables, ...this.screenKeywords().map(keyword), ...this.displayableProperties(owner)]);
        }
        if (/^use\s+\w*$/.test(head)) return this.list([...this.names("screen"), keyword("expression")]);
        if (/^(?:if|elif|showif|\$|for\b.*\bin|default\b[^=]*=|use\s+expression)\s/.test(head)) return this.expression();
        if (/^(?:for|default|python|else|transclude)\b/.test(head)) return null;
        if (/^on\s+[^ \t]*$/.test(head)) return this.list(valuesFor("screen.on").map((label): Completion => ({ label, kind: "value", rank: 0 })));

        const words = this.wordsBefore();
        const first = words[0]?.text === "has" ? words[1]?.text : words[0]?.text;
        if (!first) return this.list(valuesFor("screen.has").map((label) => ({ label, kind: "class" })));
        const displayable = this.project.registry.displayable(first) ? first : null;
        const name = displayable ?? owner;
        return this.property(words, displayable ? (words[0].text === "has" ? 2 : 1) : 0, this.displayableProperties(name), (property) => {
            if (property === "at") return this.transforms();
            if (property === "style" || property.endsWith("_style")) return null;
            return this.valued(property, "screen");
        });
    }

    // Completes `NAME VALUE` pairs, after any positional arguments.
    private property(
        words: Word[],
        skipped: number,
        properties: Completion[],
        value: (property: string) => CompletionList | null
    ): CompletionList | null {
        const known = new Set(properties.map(({ label }) => label));
        const used = new Set<string>();
        let awaiting: string | null = null;
        for (const { text } of words.slice(skipped)) {
            if (awaiting) awaiting = null;
            else if (known.has(text)) used.add((awaiting = text));
        }
        if (awaiting) return value(awaiting);
        if (this.endsInPath()) return this.expression();
        const rest = properties.filter(({ label }) => !used.has(label));
        // A first word may still be a positional argument.
        const isPositional = skipped > 0 && words.length === skipped;
        if (!isPositional) return this.list(rest);
        const expression = this.expression();
        return { start: expression.start, items: [...rest.map((item) => ({ ...item, rank: 0 })), ...expression.items] };
    }

    private valued(property: string, context: string): CompletionList {
        const values = [...valuesFor(`${context}.${property}`), ...valuesFor(property)].map((label): Completion => ({
            label,
            kind: "value",
            rank: 0,
        }));
        const expression = this.expression();
        if (this.endsInPath()) return expression;
        const isAction = /^(?:action|alternate|hovered|unhovered|clicked|changed|released)$/.test(property);
        const items = expression.items.map((item) =>
            isAction && item.engineName && engineEntry(item.engineName)?.isAction ? { ...item, rank: 0 } : item
        );
        return { start: expression.start, items: [...values, ...items] };
    }

    private enclosingDisplayable(): string {
        for (const header of this.headers) {
            const word = /^(?:has\s+)?(\w+)/.exec(header)?.[1] ?? "";
            if (word === "screen" || this.project.registry.displayable(word)) return word;
        }
        return "screen";
    }

    private displayableProperties(name: string | null): Completion[] {
        if (!name) return [];
        if (name === "screen") return ["tag", ...screenKeywords].map((label) => ({ label, kind: "property", rank: 1 }));
        const known = this.project.registry.displayable(name)?.keywords;
        return [...(known ?? engineDisplayable("fixed")!.keywords!)]
            .filter((label) => this.isAvailable(displayablePropertySince(known ? name : "fixed", label)))
            .map((label) => ({ label, kind: "property", rank: isPrefixed(label) ? 3 : 1 }));
    }

    private screenKeywords(): string[] {
        return this.isAvailable(SYNTAX_SINCE.screenLoopControl)
            ? SCREEN_KEYWORDS
            : SCREEN_KEYWORDS.filter((name) => name !== "break" && name !== "continue");
    }

    // True if the target Ren'Py version includes this feature.
    private isAvailable(since: string | undefined): boolean {
        return !since || !this.project.engineVersion?.isBefore(since);
    }

    private atlStatement(): CompletionList | null {
        const { head } = this;
        const properties = [...atlProperties]
            .filter((name) => !name.startsWith("_") && this.isAvailable(atlPropertySince(name)))
            .map((label): Completion => ({ label, kind: "property", rank: 0 }));
        const warpers = [...atlWarpers, ...this.project.registry.gameWarpers];
        const keywords = ATL_KEYWORDS.filter((name) => this.isAvailable(name === "inherit" ? SYNTAX_SINCE.atlInherit : atlPropertySince(name)));
        if (/^\w*$/.test(head)) {
            return this.list([
                ...properties,
                ...warpers.map((label): Completion => ({ label, kind: "function", detail: "warper", rank: 0 })),
                ...keywords.map(keyword),
                ...this.stores(({ kind }) => kind === "transform"),
            ]);
        }
        if (/^on\s/.test(head)) return this.list(valuesFor("transform.on").map((label) => ({ label, kind: "value" })));
        if (/^(?:contains|function|time|repeat|choice|pause|event)\s/.test(head)) return /^event\s/.test(head) ? null : this.expression();
        const words = this.wordsBefore();
        const isWarped = warpers.includes(words[0]?.text);
        if (isWarped && words.length === 1) return this.expression();
        return this.property(words, isWarped ? 2 : 0, properties, (name) => this.valued(name, "transform"));
    }

    private styleProperty(): CompletionList | null {
        const properties = [...styleProperties]
            .filter((name) => this.isAvailable(stylePropertySince(name)))
            .map((label): Completion => ({ label, kind: "property", rank: isPrefixed(label) ? 3 : 0 }));
        if (/^\w*$/.test(this.head)) return this.list([...properties, ...["is", "take", "clear", "variant"].map(keyword)]);
        if (/^(?:is|take)\s/.test(this.head)) return this.list(this.names("style"));
        return this.property(this.wordsBefore(), 0, properties, (name) => this.valued(name, "style"));
    }

    private styleHeader(words: Word[]): CompletionList | null {
        const last = words[words.length - 1].text;
        if (words.length === 1 || last === "is" || last === "take") return this.list(this.names("style"));
        return words.length === 2 ? this.list(["is", "take", "clear", "variant"].map(keyword)) : null;
    }

    private string(
        { start, quote, prefix }: OpenString,
        bracket: ReturnType<typeof scanOpen>["brackets"][number] | undefined
    ): CompletionList | null {
        const text = this.source.slice(start, this.offset);
        const isFormatted = prefix.includes("f");
        const open = isFormatted ? text.lastIndexOf("{") : text.lastIndexOf("[");
        const isEscaped = open > 0 && text[open - 1] === text[open];
        if (open >= 0 && !isEscaped && !text.slice(open).includes(isFormatted ? "}" : "]") && !/[!:]/.test(text.slice(open)))
            return this.expression();

        const tag = /\{(\/?)([^{}]*)$/.exec(text);
        if (tag && !isFormatted) return this.textTag(tag[1] === "/", tag[2]);
        if (quote.length === 3) return null;

        const before = this.source.slice(this.lineStart, start - quote.length - prefix.length);
        const callee = bracket && this.source[bracket.offset] === "(" ? this.calleeBefore(bracket.offset) : null;
        const naming = callee ? namingArgument(callee) : undefined;
        if (bracket && naming && (bracket.keyword ? bracket.keyword === naming.keyword : bracket.argument === naming.index)) {
            return this.list(this.targets(naming.target, bracket.offset), start);
        }

        const property = /(\w+)\s*=?\s*$/.exec(before)?.[1] ?? "";
        const isChannelArg =
            bracket &&
            ((/^(?:Play|Queue|Stop|PauseAudio)$/.test(callee ?? "") &&
                (bracket.keyword === "channel" || (!bracket.keyword && bracket.argument === 0))) ||
                (/^renpy\.music\.(?:play|queue|stop)$/.test(callee ?? "") && bracket.keyword === "channel"));
        if (isChannelArg) return this.list(CHANNELS.map(keyword), start);

        const isAudioActionFile =
            bracket && /^(?:Play|Queue)$/.test(callee ?? "") && (bracket.keyword === "file" || (!bracket.keyword && bracket.argument === 1));
        const isAudio =
            /^\s*(?:play|queue|voice)\b/.test(before) ||
            /_sound$|^audio$/.test(property) ||
            Boolean(isAudioActionFile) ||
            /^renpy\.music\.(?:play|queue)$/.test(callee ?? "");
        if (isAudio) return this.fileList(start, AUDIO_FILE);
        if (/(?:^|_)font$/.test(property)) return this.fileList(start, FONT_FILE);
        if (/^style(?:_prefix|_group)?$|_style$/.test(property)) return this.list(this.names("style"), start);
        const isImage =
            IMAGE_PROPERTY.test(property) ||
            /^\s*image\b.*=/.test(before) ||
            /^(?:renpy\.show|Image|Transform|Frame|Movie|im\.\w+)$/.test(callee ?? "");
        if (!isImage) return null;
        const names = [...imageNames(this.project, this.showAutomaticImages)].map((label): Completion => ({ label, kind: "image", rank: 0 }));
        return this.list([...names, ...this.files(DISPLAYABLE_FILE)], start);
    }

    private textTag(isClosing: boolean, text: string): CompletionList | null {
        if (!isClosing) {
            const link = /^a=(jump|call|show|showmenu):([\w.]*)$/.exec(text);
            if (link) {
                const items = link[1] === "jump" || link[1] === "call" ? this.names("label") : this.names("screen");
                return this.list(items, this.offset - link[2].length);
            }
            const value = /^(image|font|a)=([^=]*)$/.exec(text);
            const start = this.offset - (value?.[2].length ?? 0);
            if (value?.[1] === "image") return this.list(this.names("image"), start);
            if (value?.[1] === "font") return this.fileList(start, FONT_FILE);
            if (value) return this.list(["jump:", "call:", "show:", "showmenu:", "https://"].map(keyword), start);
        }
        if (!/^\w*$/.test(text)) return null;
        const tags = TEXT_TAGS.filter((tag) => this.isAvailable(textTagSince(tag)));
        return this.list(tags.filter((tag) => !isClosing || !/^(?:clear|done|fast|image|nw|p|space|vspace|w)$/.test(tag)).map(keyword));
    }

    private targets(target: StringTarget, offset: number): Completion[] {
        if (target.endsWith("label")) return this.names("label");
        if (target.endsWith("screen")) return this.names("screen");
        if (target === "image") return this.names("image");
        if (target === "variable") return this.stores(({ kind }) => kind === "variable" || kind === null);
        if (target === "screen variable") return this.locals();
        if (target === "field") {
            const object = /^\(\s*([\w.]+)\s*,/.exec(this.source.slice(offset, offset + 200))?.[1];
            return object ? this.members(object) : [];
        }
        return [];
    }

    private files(pattern: RegExp): Completion[] {
        return [...this.project.files.keys()].filter((file) => pattern.test(file)).map((label) => ({ label, kind: "file", rank: 1 }));
    }

    private fileList(start: number, pattern: RegExp): CompletionList {
        return this.list(this.files(pattern), start);
    }

    private labels(extra: Completion[]): CompletionList {
        const start = this.wordStart(/[\p{L}\p{N}_.]*$/u);
        const { chunks } = this.script.document;
        const chunk = chunks[this.script.document.chunkIndexAt(this.offset)];
        let label = chunk?.labelBefore ?? null;
        if (chunk) {
            const localOffset = this.offset - chunk.start;
            walk(chunk.statements, (statement) => {
                if (statement.start <= localOffset && statement.kind === "label" && statement.name && !statement.name.text.startsWith(".")) {
                    label = statement.name.text.split(".")[0];
                }
            });
        }
        const enclosing = label;
        const own = this.names("label").flatMap((item): Completion[] => {
            const isLocal = enclosing !== null && item.label.startsWith(`${enclosing}.`);
            return isLocal ? [{ ...item, label: item.label.slice(enclosing.length), rank: 0 }, item] : [item];
        });
        return this.list([...own, ...extra], start);
    }

    private names(kind: "label" | "screen" | "image" | "style"): Completion[] {
        const keys = [...this.project.allDefinitions.keys()].filter((key) => key.startsWith(`${kind}:`) && !key.startsWith("label:_call_"));
        const own = keys.map((key): Completion => ({ label: nameOf(key), kind, rank: 0 }));
        if (kind === "image") return [...imageNames(this.project, this.showAutomaticImages)].map((label) => ({ label, kind }));
        if (kind === "style") return own;
        const engine = [...engineNames[`${kind}s`]].filter((name) => !name.startsWith("_"));
        return [...own, ...engine.map((label): Completion => ({ label, kind }))];
    }

    private transforms(): CompletionList {
        const own = this.stores(({ kind }) => kind === "transform").map((item) => ({ ...item, rank: 0 }));
        return this.mostly([...own, ...engineTransforms.map((name) => ({ ...namedByEngine(name, "transform"), rank: 1 }))]);
    }

    private transitions(): CompletionList {
        const engine = engineTransitions.map((name) => ({ ...namedByEngine(name, "variable"), rank: 0 }));
        return this.mostly([...engine, ...this.stores(({ kind }) => kind === "variable")]);
    }

    // Returns suggested items, or member completions after a dot.
    private mostly(items: Completion[]): CompletionList {
        return this.endsInPath() ? this.expression() : this.list(items);
    }

    private layers(): CompletionList {
        return this.list(LAYERS.map((label) => ({ label, kind: "value" })));
    }

    private python(): CompletionList | null {
        if (/^(?:def|class)\s+\w*$/.test(this.head)) return null;
        return this.expression();
    }

    private expression(extra: Completion[] = []): CompletionList {
        const path = /((?:[\p{L}_][\p{L}\p{N}_]*\.)+)[\p{L}\p{N}_]*$/u.exec(this.source.slice(this.lineStart, this.offset));
        if (path) return this.list(this.members(path[1].slice(0, -1)));
        if (/\bsuper\([^()]*\)\.[\p{L}\p{N}_]*$/u.test(this.source.slice(this.lineStart, this.offset))) {
            return this.list(this.enclosingClasses().flatMap((owner) => this.classMembers(this.project.inheritedMembersOf(owner))));
        }
        // TODO: resolve member completions on constructor calls like `Class().x`
        // A dot after a call or number has no statically known target.
        if (this.endsInPath()) return this.list([]);
        const engine = engineMembers("").filter(({ name }) => !name.startsWith("_"));
        return this.list([
            ...extra,
            ...this.locals(),
            ...this.stores(() => true),
            ...engine.map((entry) => ({ ...fromEngine(entry), rank: 3 })),
            ...[...engineNames.variables]
                .filter((name) => /^[a-zA-Z]\w*$/.test(name))
                .map((label): Completion => ({ label, kind: "variable", rank: 3 })),
            ...ENGINE_STORES.map((label): Completion => ({ label, kind: "module", rank: 2 })),
            ...PYTHON_KEYWORDS.map((label) => ({ ...keyword(label), rank: 4 })),
            ...PYTHON_NAMES.map((label): Completion => ({ label, kind: "function", rank: 4 })),
        ]);
    }

    private locals(): Completion[] {
        const names = this.scopes().flatMap((scope) => [...scope.names.keys()]);
        return names.map((label) => ({ label, kind: "variable", detail: "local", rank: 0 }));
    }

    // Returns enclosing local scopes sorted outermost first.
    private scopes(): LocalScope[] {
        const { document } = this.script;
        const chunk = document.chunks[document.chunkIndexAt(this.offset)];
        if (!chunk) return [];
        const at = this.offset - chunk.start;
        const found = this.project.indexOf(this.script, chunk).scopes.filter(({ start, end }) => start <= at && at <= end + 1);
        return found.sort((a, b) => a.start - b.start || b.end - a.end);
    }

    // Returns main-store symbols matching `accept`.
    private stores(accept: (entry: { kind: SymbolKind | null }) => boolean): Completion[] {
        return this.storeNames("").filter(({ kind }) => accept({ kind: kind === "module" ? null : (kind as SymbolKind) }));
    }

    private storeNames(store: string): Completion[] {
        const prefix = store ? `store:${store}.` : "store:";
        const items = new Map<string, Completion>();
        const add = (key: string, detail?: string) => {
            if (!key.startsWith(prefix)) return;
            const [label, ...rest] = key.slice(prefix.length).split(".");
            if (rest.length > 0) {
                if (!items.has(label)) items.set(label, { label, kind: "module", rank: 2 });
            } else if (label) {
                items.set(label, { label, kind: kindOf(this.project, key) ?? "variable", detail, rank: 1 });
            }
        };
        const isOpen = store === "persistent";
        for (const [key, [found]] of this.project.allDefinitions) {
            if (!key.startsWith(prefix)) continue;
            const hasSub = key.includes(".", prefix.length);
            add(key, hasSub ? undefined : parametersOf(found) || undefined);
        }
        for (const key of this.project.allAssigned) {
            if (key.startsWith(prefix) && !items.has(key.slice(prefix.length))) add(key);
        }
        if (isOpen) {
            for (const script of this.project.allScripts) {
                if (!script.document.source.includes("persistent")) continue;
                for (const { occurrence, chunk } of this.project.occurrencesIn(script)) {
                    const isTyped = script === this.script && chunk.start + occurrence.end === this.offset;
                    if (!isTyped && occurrence.key.startsWith(prefix) && !items.has(occurrence.key.slice(prefix.length))) add(occurrence.key);
                }
            }
        }
        return [...items.values()];
    }

    private members(path: string): Completion[] {
        const { project } = this;
        const name = path.replace(/^(?:renpy\.)?store(?:\.|$)/, "");
        const engine = engineMembers(name)
            .filter((entry) => name || !entry.name.startsWith("_"))
            .map((entry) => ({ ...fromEngine(entry), label: entry.name.slice(name ? name.length + 1 : 0), rank: 2 }));
        const modules = name ? engineModules(name).map((label): Completion => ({ label, kind: "module", rank: 2 })) : [];
        const own = this.storeNames(name);

        const [first, ...rest] = name.split(".");
        const local = this.scopes()
            .findLast((scope) => scope.names.has(first))
            ?.names.get(first);
        const known = project.classesOf(local ? [local, ...rest].join(".") : `store:${name}`).map(({ path: owner }) => owner);
        const classes = known.length > 0 || name !== "self" ? known : this.enclosingClasses();
        return [...classes.flatMap((owner) => this.classMembers(project.membersOf(owner))), ...own, ...engine, ...modules];
    }

    private classMembers(members: Map<string, string>): Completion[] {
        return [...members].map(([label, key]): Completion => {
            const [found] = this.project.lookup(key);
            const isMethod = found?.occurrence.kind === "function" && !decoratorsOf(found).includes("property");
            const detail = (isMethod && parametersOf(found)) || undefined;
            return { label, kind: isMethod ? "method" : "property", detail, rank: label.startsWith("_") ? 2 : 0 };
        });
    }

    // Owning class path around the cursor.
    private enclosingClasses(): string[] {
        const name = this.headers.map((header) => /^class\s+(\w+)/.exec(header)?.[1]).find(Boolean);
        const chunk = this.script.document.chunks[this.script.document.chunkIndexAt(this.offset)];
        if (!name || !chunk) return [];
        const paths = this.project.indexOf(this.script, chunk).classes.map(({ path }) => path);
        return paths.filter((path) => path.split(".").pop() === name).slice(0, 1);
    }

    private calleeBefore(offset: number): string | null {
        return /([\p{L}_][\p{L}\p{N}_.]*)\s*$/u.exec(this.source.slice(Math.max(0, offset - 200), offset))?.[1] ?? null;
    }

    private keywordArguments(callee: string, offset: number): Completion[] {
        const lineStart = this.source.lastIndexOf("\n", offset - 1) + 1;
        const names = parameterNames(this.project, this.script, offset, this.source.slice(lineStart, offset), callee);
        return names.map((name) => ({ label: `${name}=`, kind: "parameter", rank: 0 }));
    }

    private wordsBefore(): Word[] {
        const words = splitWords(this.source, this.headStart, this.offset);
        const last = words[words.length - 1];
        if (last && last.end === this.offset) words.pop();
        return words;
    }
}

function keyword(label: string): Completion {
    return { label, kind: "keyword", rank: 2 };
}

function fromEngine({ name, kind, signature }: EngineEntry): Completion {
    return { label: name, kind, detail: signature, engineName: name };
}

function namedByEngine(name: string, kind: CompletionKind): Completion {
    const entry = engineEntry(name);
    return entry ? { ...fromEngine(entry), kind } : { label: name, kind };
}

function isPrefixed(property: string): boolean {
    return /^(?:insensitive|hover|idle|activate|selected)_/.test(property);
}

const RENPY_BLOCK_OPEN = /^\ufeff?"""renpy.*$/gm;
const RENPY_BLOCK_CLOSE = /^[ \t]*"""[ \t]*\r?$/gm;

function isInsideRenpyBlock(source: string, offset: number): boolean {
    RENPY_BLOCK_OPEN.lastIndex = 0;
    for (let open = RENPY_BLOCK_OPEN.exec(source); open;) {
        const start = open.index + open[0].length + 1;
        if (offset < start) return false;
        RENPY_BLOCK_CLOSE.lastIndex = start;
        const close = RENPY_BLOCK_CLOSE.exec(source);
        const end = close?.index ?? source.length;
        if (offset <= end) return true;
        if (!close) return false;
        RENPY_BLOCK_OPEN.lastIndex = end + close[0].length;
        open = RENPY_BLOCK_OPEN.exec(source);
    }
    return false;
}
