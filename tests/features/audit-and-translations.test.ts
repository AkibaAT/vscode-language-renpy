import { expect } from "chai";

import { formatAuditReport } from "src/asset-audit";
import { auditMedia } from "src/features/media";
import { translationCoverage } from "src/features/translations";
import { compileGlob, filterUnused, matchesIgnorePattern, UnusedFile } from "src/utilities/media-filter";
import { formatTranslationStub, formatTranslationStubs } from "src/utilities/translation-stubs";

import { openWithFiles as open } from "../scripts";

describe("asset audit ignore rules", () => {
    it("marks lossless sources with used compressed counterparts", () => {
        const source = ['image bg = "images/bg.avif"', "label start:", "    show eileen happy", "    play music theme", "    return"].join("\n");
        const project = open(source, [
            "images/bg.avif",
            "images/bg.png",
            "images/eileen happy.webp",
            "images/eileen happy.png",
            "images/orphan.png",
            "audio/theme.ogg",
            "audio/theme.wav",
            "audio/theme.flac",
            "audio/orphan.wav",
        ]);

        const report = auditMedia(project);
        expect(report.unused).to.deep.equal([
            { name: "audio/orphan.wav", path: "/game/audio/orphan.wav", kind: "audio", hasUsedCounterpart: false },
            { name: "audio/theme.flac", path: "/game/audio/theme.flac", kind: "audio", hasUsedCounterpart: true },
            { name: "audio/theme.wav", path: "/game/audio/theme.wav", kind: "audio", hasUsedCounterpart: true },
            { name: "images/bg.png", path: "/game/images/bg.png", kind: "image", hasUsedCounterpart: true },
            { name: "images/eileen happy.png", path: "/game/images/eileen happy.png", kind: "image", hasUsedCounterpart: true },
            { name: "images/orphan.png", path: "/game/images/orphan.png", kind: "image", hasUsedCounterpart: false },
        ]);
    });

    it("prefers compressed audio over source audio", () => {
        const project = open("label start:\n    play music song\n", ["audio/song.wav", "audio/song.ogg"]);
        const report = auditMedia(project);
        expect(report.unused).to.deep.equal([{ name: "audio/song.wav", path: "/game/audio/song.wav", kind: "audio", hasUsedCounterpart: true }]);
    });

    it("recognizes audio.name references in play statements and case-insensitive stems", () => {
        const source = 'label start:\n    play music audio.bgm\n    $ x = "castle_theme"\n    return\n';
        const project = open(source, ["audio/bgm.ogg", "images/Castle_Theme.png", "audio/unused.ogg"]);
        const report = auditMedia(project);
        expect(report.unused.map(({ name }) => name)).to.deep.equal(["audio/unused.ogg"]);
    });

    it("matches gitignore-style globs case-insensitively", () => {
        expect(compileGlob("")).to.equal(null);
        expect(compileGlob("   # comment")).to.equal(null);

        expect(matchesIgnorePattern("audio/bgm.WAV", "*.wav")).to.equal(true);
        expect(matchesIgnorePattern("bgm.wav", "*.wav")).to.equal(true);
        expect(matchesIgnorePattern("audio/bgm.ogg", "*.wav")).to.equal(false);

        expect(matchesIgnorePattern("images/bg.png", "*.{png,wav}")).to.equal(true);
        expect(matchesIgnorePattern("audio/bgm.wav", "*.{png,wav}")).to.equal(true);
        expect(matchesIgnorePattern("images/bg.avif", "*.{png,wav}")).to.equal(false);

        expect(matchesIgnorePattern("source/sub/raw.psd", "source/**")).to.equal(true);
        expect(matchesIgnorePattern("gui", "gui/**")).to.equal(false);
        expect(matchesIgnorePattern("gui/a.png", "gui/**")).to.equal(true);
        expect(matchesIgnorePattern("images/raw/a.png", "images/raw/")).to.equal(true);
        expect(matchesIgnorePattern("images/masters/ch1/bg.png", "**/masters/**")).to.equal(true);
        expect(matchesIgnorePattern("images/spare.png", "images/spare.png")).to.equal(true);
        expect(matchesIgnorePattern("images/other.png", "images/spare.png")).to.equal(false);
    });

    it("guards compileGlob against pathological patterns without breaking valid multi-segment globs", () => {
        expect(compileGlob("a".repeat(257))).to.equal(null);
        expect(compileGlob("{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}")).to.equal(null);
        expect(matchesIgnorePattern("images/sub/a.png", "**/**/sub/*.png")).to.equal(true);
        expect(matchesIgnorePattern("a/x/b/y/c/z/d/file.png", "**/a/**/b/**/c/**/d/**")).to.equal(true);
        expect(matchesIgnorePattern("xsub/a.png", "**/sub/*.png")).to.equal(false);

        const matcher = compileGlob("a/*a*a*a*a*a*a*a*a*a*a*a!");
        expect(matcher).to.not.equal(null);
        const start = Date.now();
        expect(matcher!.test(`a/${"a".repeat(200)}`)).to.equal(false);
        expect(Date.now() - start).to.be.lessThan(50);
    });

    it("enforces word boundaries and keyword guards when matching unused image stems", () => {
        const source = ["label start:", "    $ items.append(1)", "    $ my_hero_var = 1", '    $ bg = "forest_night"', "    return"].join("\n");
        const project = open(source, [
            "images/a.png",
            "images/end.png",
            "images/item.png",
            "images/hero.png",
            "images/start.png",
            "images/return.png",
            "images/forest_night.png",
        ]);
        const report = auditMedia(project);
        expect(report.unused.map(({ name }) => name)).to.deep.equal([
            "images/a.png",
            "images/end.png",
            "images/hero.png",
            "images/item.png",
            "images/return.png",
            "images/start.png",
        ]);
    });

    it("recognizes Unicode asset filenames as referenced", () => {
        const project = open('image cafe = "images/café.png"\n', ["images/café.png", "images/unused.png"]);
        const report = auditMedia(project);
        expect(report.missing).to.deep.equal([]);
        expect(report.unused.map(({ name }) => name)).to.deep.equal(["images/unused.png"]);
    });

    it("filters unused files by glob and counterpart rule", () => {
        const unused: UnusedFile[] = [
            { name: "images/bg.png", path: "/game/images/bg.png", kind: "image", hasUsedCounterpart: true },
            { name: "images/orphan.png", path: "/game/images/orphan.png", kind: "image", hasUsedCounterpart: false },
            { name: "audio/theme.wav", path: "/game/audio/theme.wav", kind: "audio", hasUsedCounterpart: true },
            { name: "audio/orphan.wav", path: "/game/audio/orphan.wav", kind: "audio", hasUsedCounterpart: false },
            { name: "source/sketch.png", path: "/game/source/sketch.png", kind: "image", hasUsedCounterpart: false },
        ];

        const filtered = filterUnused(unused, { patterns: ["source/**", "# ignored", "audio/*.wav"], ignoreConvertedSources: true });
        expect(filtered.visible.map(({ name }) => name)).to.deep.equal(["images/orphan.png"]);
        expect(filtered.ignored.map(({ file, reason }) => [file.name, reason])).to.deep.equal([
            ["images/bg.png", "converted original"],
            ["audio/theme.wav", "audio/*.wav"],
            ["audio/orphan.wav", "audio/*.wav"],
            ["source/sketch.png", "source/**"],
        ]);
    });

    it("formats an asset audit Markdown report with clickable links and ignore rules", () => {
        const report = {
            referenced: 5,
            existing: 4,
            missing: [{ path: "/game/script.rpy", asset: "images/missing.png", start: { line: 9, character: 4 }, end: { line: 9, character: 22 } }],
            unused: [
                { name: "images/bg.png", path: "/game/images/bg.png", kind: "image" as const, hasUsedCounterpart: true },
                { name: "images/orphan [v2] (1).png", path: "/game/images/orphan [v2] (1).png", kind: "image" as const, hasUsedCounterpart: false },
            ],
        };
        const sizes = new Map<string, number | null>([
            ["/game/images/bg.png", 2048],
            ["/game/images/orphan [v2] (1).png", 1024],
        ]);
        const md = formatAuditReport(report, { patterns: [], ignoreConvertedSources: true }, sizes, () => "game/script.rpy");
        expect(md).to.include("# Ren'Py Asset Audit");
        expect(md).to.include("- **Missing:** 1");
        expect(md).to.include("- **Unused:** 1 (1.0 KB)");
        expect(md).to.include("- **Ignored:** 1");
        expect(md).to.include("[game/script.rpy:10](file:///game/script.rpy#L10)");
        expect(md).to.include("[images/orphan \\[v2\\] (1).png](file:///game/images/orphan%20%5Bv2%5D%20%281%29.png) (1.0 KB)");
        expect(md).to.include("## Ignored Unused Assets (1)");
        expect(md).to.include("`converted original`");
    });
});

describe("translation coverage entries and stubs", () => {
    it("records missing line metadata and formats stubs", () => {
        const project = open(
            [
                "define e = Character('Eileen')",
                "label start:",
                '    e "Translated line."',
                '    e happy "Missing character line."',
                '    "Missing narration."',
            ].join("\n"),
            [],
            "/game/script.rpy"
        );
        const initial = translationCoverage(project);
        expect(initial.total).to.equal(3);
        expect(initial.languages).to.deep.equal([]);

        // Find the generated ID for the first line by adding a bogus translate block first.
        project.load([["/game/tl/french/script.rpy", 'translate french nonexistent:\n    ""\n']]);
        const allMissing = translationCoverage(project);
        const [firstId, secondId, thirdId] = allMissing.languages[0].missing;
        expect(allMissing.entries[secondId]).to.deep.equal({
            id: secondId,
            path: "/game/script.rpy",
            line: 3,
            who: "e",
            prefix: "e happy",
            text: "Missing character line.",
            code: 'e happy "Missing character line."',
        });
        expect(allMissing.entries[thirdId]).to.deep.equal({
            id: thirdId,
            path: "/game/script.rpy",
            line: 4,
            who: null,
            prefix: "",
            text: "Missing narration.",
            code: '"Missing narration."',
        });

        project.load([["/game/tl/french/script.rpy", `translate french ${firstId}:\n    e "Ligne traduite."\n`]]);
        const report = translationCoverage(project);
        expect(report.languages).to.deep.equal([{ language: "french", translated: 1, missing: [secondId, thirdId] }]);
        expect(report.entries).to.not.have.property(firstId);

        expect(formatTranslationStub("french", report.entries[secondId], "game/script.rpy")).to.equal(
            `# game/script.rpy:4\ntranslate french ${secondId}:\n\n    # e happy "Missing character line."\n    e happy ""`
        );
        expect(formatTranslationStubs("french", [report.entries[secondId], report.entries[thirdId]], () => "game/script.rpy")).to.equal(
            [
                `# game/script.rpy:4\ntranslate french ${secondId}:\n\n    # e happy "Missing character line."\n    e happy ""`,
                `# game/script.rpy:5\ntranslate french ${thirdId}:\n\n    # "Missing narration."\n    ""`,
            ].join("\n\n") + "\n"
        );
    });

    it("handles empty translation stubs, conditional translate blocks, and translate None blocks", () => {
        const project = open(
            ["label start:", '    "Hello."', '    "Friend."', "translate None strings:", '    old "Hi"', '    new "Hello"'].join("\n"),
            [],
            "/game/script.rpy"
        );
        project.load([["/game/tl/spanish/script.rpy", 'translate spanish start_00000000:\n    ""\n']]);
        const initial = translationCoverage(project);
        expect(initial.total).to.equal(2);
        const [, secondId] = initial.languages[0].missing;
        project.load([
            ["/game/tl/spanish/script.rpy", `translate spanish ${secondId}:\n    if female:\n        "Amiga."\n    else:\n        "Amigo."\n`],
        ]);
        const report = translationCoverage(project);
        expect(report.languages).to.deep.equal([{ language: "spanish", translated: 1, missing: [initial.languages[0].missing[0]] }]);
    });

    it("does not double-count explicit id or underscore-label dialogue lines", () => {
        const project = open(
            ["label start:", '    "With explicit id." id custom_line', "label _hidden:", '    "Under hidden label."'].join("\n"),
            [],
            "/game/script.rpy"
        );
        project.load([["/game/tl/french/script.rpy", 'translate french nonexistent:\n    ""\n']]);
        const initial = translationCoverage(project);
        expect(initial.total).to.equal(2);
        expect(initial.languages[0].missing).to.have.length(2);
        expect(initial.languages[0].missing).to.include("custom_line");
        for (const id of initial.languages[0].missing) {
            expect(initial.entries).to.have.property(id);
        }

        // Translating via explicit id marks that line translated.
        project.load([["/game/tl/french/script.rpy", 'translate french custom_line:\n    "Avec id."\n']]);
        const partial = translationCoverage(project);
        expect(partial.total).to.equal(2);
        expect(partial.languages[0].translated).to.equal(1);
        expect(partial.languages[0].missing).to.have.length(1);
    });

    it("preserves nointeract, say arguments, and with clauses in generated translation stubs", () => {
        const project = open(
            ["define e = Character('Eileen')", "label start:", '    e "Wait..." nointeract (cb_args=1) with dissolve'].join("\n"),
            [],
            "/game/script.rpy"
        );
        project.load([["/game/tl/french/script.rpy", 'translate french nonexistent:\n    ""\n']]);
        const report = translationCoverage(project);
        const [id] = report.languages[0].missing;
        expect(formatTranslationStub("french", report.entries[id], "game/script.rpy")).to.equal(
            `# game/script.rpy:3\ntranslate french ${id}:\n\n    # e "Wait..." nointeract (cb_args=1) with dissolve\n    e "" nointeract (cb_args=1) with dissolve`
        );
    });
});
