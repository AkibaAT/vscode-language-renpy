import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";

import { expect } from "chai";
import { Uri } from "vscode";

import { mediaHoverAt, MediaHoverTarget, resolveImageForPreview } from "src/features/media-preview";
import { commandLink, createLivePreviewStore, decodeLivePng, escapeMarkdown, inlineCode } from "src/media-hover";
import { isUnsupportedRequestError } from "src/utilities/format";

import { open, openWithFiles } from "../scripts";

function hoverAt(marked: string, files: string[] = []) {
    const { project, script, position } = open(marked, files);
    return mediaHoverAt(project, script, position);
}

function expectImage(hit: MediaHoverTarget | null) {
    expect(hit?.kind).to.equal("image");
    return hit as Extract<MediaHoverTarget, { kind: "image" }>;
}

describe("media hover analysis", () => {
    it("resolves show and scene for auto-defined images", () => {
        const sceneHit = expectImage(
            hoverAt("label start:\n    scene ^bg room\n    show eileen happy\n    return", ["images/bg room.png", "images/eileen happy.webp"])
        );
        expect(sceneHit.sourceKind).to.equal("scene");
        expect(sceneHit.file).to.deep.equal({ path: "/game/images/bg room.png", name: "bg room" });
        expect(sceneHit.imageName).to.deep.equal(["bg", "room"]);

        const showHit = expectImage(
            hoverAt("label start:\n    scene bg room\n    show ^eileen happy\n    return", ["images/bg room.png", "images/eileen happy.webp"])
        );
        expect(showHit.sourceKind).to.equal("show");
        expect(showHit.file).to.deep.equal({ path: "/game/images/eileen happy.webp", name: "eileen happy" });
    });

    it("resolves image definitions through wrappers, aliases, and ATL first frames", () => {
        const hero = expectImage(
            hoverAt('image hero = Transform("images/hero_base.png", zoom=1.2)\nlabel start:\n    show ^hero\n    return', ["images/hero_base.png"])
        );
        expect(hero.file?.path).to.equal("/game/images/hero_base.png");

        const alias = expectImage(
            hoverAt('image hero = "images/hero_base.png"\nimage hero_copy = "hero"\nlabel start:\n    show ^hero_copy\n    return', [
                "images/hero_base.png",
            ])
        );
        expect(alias.file?.path).to.equal("/game/images/hero_base.png");

        const blink = expectImage(
            hoverAt('image blink:\n    "images/blink1.png"\n    pause 0.5\n    "images/blink2.png"\nlabel start:\n    show ^blink', [
                "images/blink1.png",
                "images/blink2.png",
            ])
        );
        expect(blink.file?.path).to.equal("/game/images/blink1.png");
        expect(blink.note).to.equal("Animated image (first frame)");
    });

    it("returns live imageName targets for layeredimage headers, attributes, and missing static assets", () => {
        const source = [
            "layeredimage eileen:",
            "    group outfit:",
            "        attribute casual default",
            "        attribute dress",
            "label start:",
            "    show mystery smiling",
        ].join("\n");

        const headerHit = expectImage(hoverAt(source.replace("layeredimage eileen", "lay^eredimage eileen")));
        expect(headerHit.sourceKind).to.equal("layeredimage");
        expect(headerHit.imageName).to.deep.equal(["eileen"]);
        expect(headerHit.file).to.equal(undefined);

        const attrHit = expectImage(hoverAt(source.replace("attribute dress", "attribute ^dress")));
        expect(attrHit.sourceKind).to.equal("layeredimage");
        expect(attrHit.imageName).to.deep.equal(["eileen", "dress"]);
        expect(attrHit.file).to.equal(undefined);

        const mysteryHit = expectImage(hoverAt(source.replace("show mystery smiling", "show ^mystery smiling")));
        expect(mysteryHit.imageName).to.deep.equal(["mystery", "smiling"]);
        expect(mysteryHit.file).to.equal(undefined);
    });

    it("resolves say statements with character attributes and show expression", () => {
        const hit = expectImage(
            hoverAt('define e = Character("Eileen", image="eileen")\nlabel start:\n    e ^happy "Hello!"\n    return', ["images/eileen happy.png"])
        );
        expect(hit.sourceKind).to.equal("say");
        expect(hit.file?.path).to.equal("/game/images/eileen happy.png");
        expect(hit.imageName).to.deep.equal(["eileen", "happy"]);

        const exprHit = expectImage(hoverAt('label start:\n    show ^expression Transform("images/a.png", zoom=1.2)\n', ["images/a.png"]));
        expect(exprHit.file?.path).to.equal("/game/images/a.png");

        const cycle = openWithFiles('image a = "b"\nimage b = "a"\n', []);
        expect(resolveImageForPreview(cycle, ["a"]).file).to.equal(undefined);
    });

    it("merges prior show and sticky say attributes for layeredimages like Ren'Py", () => {
        const header = [
            'define mike = Character("Mike", image="mike")',
            "layeredimage mike:",
            "    group outfit:",
            "        attribute suit default",
            "        attribute casual",
            "        attribute uniform",
            "    group mood:",
            "        attribute neutral default",
            "        attribute raised_eyebrow",
            "        attribute surprised",
            "        attribute angry",
            "    group accessories multiple:",
            "        attribute glasses default",
            "        attribute scarf",
        ].join("\n");

        // Indented label block: show -> sticky say -> @temporary say -> subsequent say -> show with ATL.
        const indented = [
            header,
            "label chapter1:",
            "    show mike casual scarf neutral",
            '    mike raised_eyebrow "First"',
            '    mike @angry "Temporary!"',
            '    mike surprised "What? 1"',
            "    show mike neutral:",
            "        xalign 0.5",
        ].join("\n");

        const firstSay = expectImage(hoverAt(indented.replace("mike raised_eyebrow", "mike ^raised_eyebrow")));
        expect(firstSay.imageName).to.deep.equal(["mike", "casual", "scarf", "raised_eyebrow"]);
        expect(firstSay.fallbackImageName).to.deep.equal(["mike", "raised_eyebrow"]);

        const tempSay = expectImage(hoverAt(indented.replace("mike @angry", "mike ^@angry")));
        expect(tempSay.imageName).to.deep.equal(["mike", "casual", "scarf", "angry"]);

        const afterTemp = expectImage(hoverAt(indented.replace("mike surprised", "mike ^surprised")));
        expect(afterTemp.imageName).to.deep.equal(["mike", "casual", "scarf", "surprised"]);

        const laterShow = expectImage(hoverAt(indented.replace("show mike neutral:", "show ^mike neutral:")));
        expect(laterShow.imageName).to.deep.equal(["mike", "casual", "scarf", "neutral"]);

        // Unindented top-level statements after label (multiple chunks), plus negated default & separate layers.
        const unindented = [
            header,
            "label chapter2:",
            "show mike uniform -glasses",
            "hide hud onlayer screens",
            'mike surprised "Still uniform, no glasses"',
            "scene bg bridge",
            'mike surprised "After scene reset"',
        ].join("\n");

        const beforeReset = expectImage(hoverAt(unindented.replace('mike surprised "Still', 'mike ^surprised "Still')));
        expect(beforeReset.imageName).to.deep.equal(["mike", "uniform", "-glasses", "surprised"]);

        const afterReset = expectImage(hoverAt(unindented.replace('mike surprised "After', 'mike ^surprised "After')));
        expect(afterReset.imageName).to.deep.equal(["mike", "surprised"]);
        expect(afterReset.fallbackImageName).to.equal(undefined);

        // Control flow: inside branches, after branches (intersection), and label after return.
        const branching = [
            header,
            "label branch_test:",
            "    show mike uniform scarf neutral",
            "    if flag:",
            '        mike raised_eyebrow "In if"',
            "    else:",
            "        show mike casual",
            '        mike surprised "In else"',
            '    mike angry "After if/else"',
            "    return",
            "label fresh_label:",
            '    mike surprised "Fresh"',
        ].join("\n");

        const inIf = expectImage(hoverAt(branching.replace('mike raised_eyebrow "In if"', 'mike ^raised_eyebrow "In if"')));
        expect(inIf.imageName).to.deep.equal(["mike", "uniform", "scarf", "raised_eyebrow"]);

        const inElse = expectImage(hoverAt(branching.replace('mike surprised "In else"', 'mike ^surprised "In else"')));
        expect(inElse.imageName).to.deep.equal(["mike", "scarf", "casual", "surprised"]);

        const afterIfElse = expectImage(hoverAt(branching.replace('mike angry "After', 'mike ^angry "After')));
        expect(afterIfElse.imageName).to.deep.equal(["mike", "scarf", "angry"]);

        const afterReturn = expectImage(hoverAt(branching.replace('mike surprised "Fresh"', 'mike ^surprised "Fresh"')));
        expect(afterReturn.imageName).to.deep.equal(["mike", "surprised"]);
    });

    it("merges prior show attributes for static auto-defined images without creating impossible combinations", () => {
        const files = [
            "images/eileen casual happy.png",
            "images/eileen casual sad.png",
            "images/eileen dress happy.png",
            "images/eileen dress sad.png",
        ];
        const source = [
            'define e = Character("Eileen", image="eileen")',
            "label start:",
            "    show eileen dress happy",
            '    e sad "Oh no!"',
            "    return",
        ].join("\n");

        const hit = expectImage(hoverAt(source.replace("e sad", "e ^sad"), files));
        expect(hit.imageName).to.deep.equal(["eileen", "dress", "sad"]);
        expect(hit.file?.path).to.equal("/game/images/eileen dress sad.png");
    });

    it("resolves play music, play sound, voice, quoted media paths, and audio.<name> references", () => {
        const source = [
            'define audio.fanfare = "audio/win_fanfare.ogg"',
            "label start:",
            "    play music theme",
            '    play sound "audio/click.wav"',
            "    voice fanfare",
            '    $ renpy.movie_cutscene("movies/intro.webm")',
            '    $ bg = "images/bg_title.png"',
            "    $ ref = audio.theme",
            "    return",
        ].join("\n");
        const files = ["audio/theme.wav", "audio/theme.ogg", "audio/click.wav", "audio/win_fanfare.ogg", "movies/intro.webm", "images/bg_title.png"];

        const musicHit = hoverAt(source.replace("play music theme", "play ^music theme"), files);
        expect(musicHit?.kind).to.equal("audio");
        if (musicHit?.kind === "audio") {
            expect(musicHit.path).to.equal("/game/audio/theme.ogg");
            expect(musicHit.channel).to.equal("music");
        }

        const clickHit = hoverAt(source.replace("audio/click.wav", "au^dio/click.wav"), files);
        expect(clickHit?.kind).to.equal("audio");
        if (clickHit?.kind === "audio") {
            expect(clickHit.path).to.equal("/game/audio/click.wav");
            expect(clickHit.channel).to.equal("sound");
        }

        const voiceHit = hoverAt(source.replace("voice fanfare", "voice ^fanfare"), files);
        expect(voiceHit?.kind).to.equal("audio");
        if (voiceHit?.kind === "audio") {
            expect(voiceHit.path).to.equal("/game/audio/win_fanfare.ogg");
            expect(voiceHit.channel).to.equal("voice");
        }

        const videoHit = hoverAt(source.replace("movies/intro.webm", "mo^vies/intro.webm"), files);
        expect(videoHit?.kind).to.equal("video");
        if (videoHit?.kind === "video") expect(videoHit.path).to.equal("/game/movies/intro.webm");

        const imgStrHit = expectImage(hoverAt(source.replace("images/bg_title.png", "ima^ges/bg_title.png"), files));
        expect(imgStrHit.sourceKind).to.equal("file");
        expect(imgStrHit.file?.path).to.equal("/game/images/bg_title.png");

        const refHit = hoverAt(source.replace("audio.theme", "audio.t^heme"), files);
        expect(refHit?.kind).to.equal("audio");
        if (refHit?.kind === "audio") expect(refHit.path).to.equal("/game/audio/theme.ogg");
    });

    it("classifies unsupported debug requests and escapes markdown helpers", () => {
        expect(isUnsupportedRequestError("Unknown request")).to.equal(true);
        expect(isUnsupportedRequestError("Unsupported command")).to.equal(true);
        expect(isUnsupportedRequestError("Image not found")).to.equal(false);
        expect(isUnsupportedRequestError("Live preview timeout")).to.equal(false);

        expect(escapeMarkdown("line1\n$(error) *bold* <b>")).to.equal("line1 \\$\\(error\\) \\*bold\\* &lt;b&gt;");
        expect(inlineCode("a`b\nc")).to.equal("``a`b c``");
        expect(inlineCode("`edge`")).to.equal("`` `edge` ``");
        const link = commandLink("Open", "renpy.mediaPreview.openFile", "/game/hero (1).png");
        expect(link).to.include("%28").and.to.include("%29");
        expect(link.slice(link.indexOf("(command:") + 1, -1)).to.not.match(/[()]/);
    });

    it("stores live PNG previews as short file URIs instead of oversized data URIs", async () => {
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const largePng = Buffer.concat([pngHeader, Buffer.alloc(185_000, 0x41)]);
        const smallPng = Buffer.concat([pngHeader, Buffer.from([1, 2, 3, 4])]);
        const otherPng = Buffer.concat([pngHeader, Buffer.from([5, 6, 7, 8])]);

        expect(decodeLivePng(largePng.toString("base64"))).to.deep.equal(largePng);
        expect(decodeLivePng(Buffer.from("not a png").toString("base64"))).to.equal(null);
        expect(decodeLivePng("not!base64")).to.equal(null);

        const store = createLivePreviewStore({ maxFiles: 2 });
        let dirPath: string | undefined;
        try {
            const largeUri = await store.resolveUri(largePng);
            expect(largeUri).to.be.a("string");
            expect(largeUri!.startsWith("file://")).to.equal(true);
            expect(largeUri!.length).to.be.lessThan(512);

            const largePath = Uri.parse(largeUri!).fsPath;
            dirPath = path.dirname(largePath);
            expect(await readFile(largePath)).to.deep.equal(largePng);

            // Identical bytes reuse the same file URI.
            expect(await store.resolveUri(largePng)).to.equal(largeUri);

            // Different bytes get distinct URIs and evict oldest beyond maxFiles.
            const smallUri = await store.resolveUri(smallPng);
            const otherUri = await store.resolveUri(otherPng);
            expect(smallUri).to.not.equal(largeUri);
            expect(otherUri).to.not.equal(smallUri);
            let evictedExists = true;
            try {
                await stat(largePath);
            } catch {
                evictedExists = false;
            }
            expect(evictedExists).to.equal(false);
        } finally {
            await store.dispose();
        }

        expect(dirPath).to.be.a("string");

        let dirExists = true;
        try {
            await stat(dirPath!);
        } catch {
            dirExists = false;
        }
        expect(dirExists).to.equal(false);

        // When temp storage is unavailable, only small PNGs fall back to data: URIs;
        // oversized PNGs return null rather than exceeding VS Code's MarkdownString cap.
        const unwritable = createLivePreviewStore({ rootDir: path.join(dirPath!, "nonexistent", "nested") });
        try {
            expect(await unwritable.resolveUri(smallPng)).to.equal(`data:image/png;base64,${smallPng.toString("base64")}`);
            expect(await unwritable.resolveUri(largePng)).to.equal(null);
        } finally {
            await unwritable.dispose();
        }
    });
});
