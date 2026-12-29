import { expect } from "chai";

import { Problem } from "src/analysis/project";
import { versionProblems } from "src/features/compatibility";
import { complete } from "src/features/completion";
import { pythonProblemsAsync } from "src/features/python-problems";
import { dialogueIdentifiers, identifierRules } from "src/features/translations";
import { EngineVersion } from "src/parser/engine-version";
import { PythonWorker } from "src/server/python-worker";

import examples from "../parser/oracle/versions.json";
import { Files, open } from "../scripts";

interface Example {
    name: string;
    since: string;
    until?: string;
    message?: string;
    config?: Record<string, boolean>;
    source: string;
}

function problems(files: Files | string, version: string): Problem[] {
    const { project, script } = open(files);
    project.engineVersion = EngineVersion.parse(version);
    const errors = project.problems(script.path).filter(({ severity }) => severity === "error");
    return [...errors, ...versionProblems(project, script)];
}

function messages(files: Files | string, version: string): string[] {
    return problems(files, version).map(({ message }) => message);
}

/** A version that sorts right before a release. */
function before(release: string): string {
    const [major, minor, patch] = release.split(".").map(Number);
    return patch > 0 ? `${major}.${minor}.${patch - 1}` : `${major}.${minor - 1}.99`;
}

describe("engine versions", () => {
    // `check_versions.py` runs the same examples on a real engine.
    for (const { name, since, until, message: expected, config, source: script } of examples as Example[]) {
        it(`${since}: ${name}`, () => {
            const lines = Object.entries(config ?? {}).map(([variable, value]) => `    config.${variable} = ${value ? "True" : "False"}\n`);
            const source = { "b.rpy": script, ...(config && { "a.rpy": `python early:\n${lines.join("")}` }) };
            expect(messages(source, since)).to.deep.equal([]);
            if (until) {
                expect(messages(source, before(until))).to.deep.equal([]);
                expect(messages(source, until)).to.have.length(1);
                expect(messages(source, until)[0]).to.contain(expected ?? `Ren'Py ${until} and newer reject`);
            }
            if (EngineVersion.parse(since)?.isBefore("8.0.1")) return;
            const found = messages(source, before(since));
            expect(found).to.have.length.greaterThan(0);
            for (const message of found) expect(message).to.contain(`needs Ren'Py ${since} or newer. This project uses ${before(since)}.`);
        });
    }

    it("emits no version diagnostics when target version is unknown", () => {
        const { project, script } = open("transform a:\n    inherit zoom\n");
        expect(versionProblems(project, script)).to.deep.equal([]);
    });

    it("reports syntax removed in newer releases", () => {
        const source = "translate None a_12345678:\n    pass\ntransform t(*, b):\n    pass\n";
        const { project, script } = open(source);
        expect(versionProblems(project, script).map(({ message, severity }) => [message, severity])).to.deep.equal([
            ["Ren'Py 8.1.0 and newer reject a block of translate None unless config.check_translate_none is False.", "warning"],
            ["Ren'Py 8.2.0 and newer reject a transform parameter that must be given by name.", "warning"],
        ]);
        expect(messages(source, "7.5.3")).to.deep.equal([]);
        expect(messages(source, "7.7.0")).to.include("Ren'Py 7.7.0 and newer reject a transform parameter that must be given by name.");
    });

    it("highlights the unsupported span", () => {
        const [{ start, end, severity, code }] = problems("screen s():\n    use t as u\n", "8.3.7");
        expect([start, end]).to.deep.equal([
            { line: 1, character: 13 },
            { line: 1, character: 14 },
        ]);
        expect([severity, code]).to.deep.equal(["error", "engine-version"]);
    });

    it("maps diagnostics to Ren'Py 7.x version numbers", () => {
        const source = "screen s():\n    areapicker\n    input action x\n    use t as u\n";
        expect(messages(source, "7.5.3")).to.deep.equal([
            "The areapicker statement needs Ren'Py 7.6.0 or newer. This project uses 7.5.3.",
            "The property 'action' of input needs Ren'Py 7.8.0 or newer. This project uses 7.5.3.",
            "The as clause of use needs Ren'Py 8.4.0 or newer. This project uses 7.5.3.",
        ]);
        expect(messages(source, "7.8.7")).to.have.length(1);
    });

    it("checks version-gated features inside nested blocks", () => {
        const source = [
            "screen s():",
            "    for i in x:",
            "        if i:",
            "            frame:",
            "                at transform:",
            "                    on show:",
            "                        parallel:",
            "                            fps 10",
            "                bar value i action y",
            "",
        ].join("\n");
        expect(problems(source, "8.2.0").map(({ start }) => start.line)).to.have.members([7, 8]);
    });

    it("validates text tags in dialogue strings", () => {
        const source =
            'label a:\n    "{shader=wave}Hi{/shader}"\n    menu:\n        "{feature:liga=0}Yes":\n            pass\nscreen s():\n    text _("{axis:width=125}a")\n';
        expect(messages(source, "8.1.0")).to.deep.equal([
            "The text tag 'shader' needs Ren'Py 8.3.0 or newer. This project uses 8.1.0.",
            "The text tag 'feature' needs Ren'Py 8.4.0 or newer. This project uses 8.1.0.",
            "The text tag 'axis' needs Ren'Py 8.2.0 or newer. This project uses 8.1.0.",
        ]);
        expect(messages('label a:\n    "{{shader=wave} {b}Hi{/b}"\n', "8.1.0")).to.deep.equal([]);
    });

    it("allows game-defined text tags and displayables", () => {
        const files = {
            "a.rpy": 'label a:\n    "{shader=wave}Hi{/shader}"\nscreen s():\n    areapicker\n',
            "b.rpy":
                'init python:\n    config.custom_text_tags["shader"] = f\npython early:\n    renpy.register_sl_displayable("areapicker", f, "x", 0)\n',
        };
        expect(messages(files, "8.0.0")).to.deep.equal([]);
    });

    it("reports _ren.py scripts unsupported before Ren'Py 8.1", () => {
        const files = { "a_ren.py": '"""renpy\ninit python:\n"""\nx = 1\n' };
        expect(messages(files, "8.0.3")).to.deep.equal(["A script in a _ren.py file needs Ren'Py 8.1.0 or newer. This project uses 8.0.3."]);
        expect(messages(files, "8.1.0")).to.deep.equal([]);
    });

    it("checks Python 3.12 syntax rules against the target Ren'Py version", async () => {
        const worker = new PythonWorker();
        worker.configure(process.platform === "win32" ? "python" : "python3");
        try {
            const matchStmt = "init python:\n    match x:\n        case 1:\n            pass\n";
            const { project, script } = open(matchStmt);
            project.engineVersion = EngineVersion.parse("8.3.0");
            expect(await pythonProblemsAsync(project, script, worker)).to.have.length.greaterThan(0);
            project.engineVersion = EngineVersion.parse("8.4.0");
            expect(await pythonProblemsAsync(project, script, worker)).to.deep.equal([]);
        } finally {
            worker.dispose();
        }

        const rawTriple = 'screen s():\n    text R"""a "b" c"""\n';
        expect(messages(rawTriple, "8.0.0")).to.have.length.greaterThan(0);
        expect(messages(rawTriple, "8.1.0")).to.deep.equal([]);
    });

    it("invalidates custom statement cache when registrations change", () => {
        const { project } = open({
            "a.rpy": "python early:\n    pass\n",
            "b.rpy": "label start:\n    mycmd 1\n",
        });
        project.engineVersion = EngineVersion.parse("8.4.0");
        expect(project.registry.statement("mycmd")).to.equal(undefined);
        expect(project.script("b.rpy")!.document.issues()).to.have.length.greaterThan(0);

        project.change("a.rpy", [{ range: null, text: 'python early:\n    renpy.register_statement("mycmd", parse=p)\n' }]);
        project.settle("a.rpy");
        expect(project.registry.statement("mycmd")).to.not.equal(undefined);
        expect(project.script("b.rpy")!.document.issues()).to.deep.equal([]);
        expect(versionProblems(project, project.script("b.rpy")!)).to.deep.equal([]);

        project.change("a.rpy", [{ range: null, text: "python early:\n    pass\n" }]);
        project.settle("a.rpy");
        expect(project.registry.statement("mycmd")).to.equal(undefined);
        expect(project.script("b.rpy")!.document.issues()).to.have.length.greaterThan(0);
    });

    it("filters completions by target engine version", () => {
        const offered = (source: string, version: string | null) => {
            const { project, script, position } = open(source);
            project.engineVersion = version === null ? null : EngineVersion.parse(version);
            return complete(project, script, position)!.items.map(({ label }) => label);
        };
        const cases: [string, string, string][] = [
            ["screen s():\n    ^\n", "areapicker", "8.1.0"],
            ["screen s():\n    for i in x:\n        ^\n", "break", "8.1.0"],
            ["screen s():\n    bar value x ^\n", "action", "8.6.0"],
            ["transform a:\n    ^\n", "fps", "8.3.0"],
            ["style a:\n    ^\n", "hover_shaper", "8.2.0"],
            ['label a:\n    "{^\n', "shader", "8.3.0"],
        ];
        for (const [source, name, since] of cases) {
            expect(offered(source, null)).to.include(name);
            expect(offered(source, since)).to.include(name);
            expect(offered(source, before(since))).to.not.include(name);
        }
    });
});

describe("translation identifiers by version", () => {
    const script = [
        "label start:",
        '    voice "a.ogg"',
        '    "One."',
        '    voice   "b.ogg"   # a comment',
        '    e "Two."',
        "    nvl clear",
        "    show eileen",
        '    "Five."',
        '    voice "c.ogg"',
        "    menu:",
        '        e "Which?"',
        '        "x":',
        "            pass",
        "",
    ].join("\n");
    // Computed by those releases of Ren'Py.
    const withVoice = ["start_66713e82", "start_1305542f", "start_0ea34b2b", "start_fda10653"];
    const onlySay = ["start_bef6a526", "start_1b12f5ad", "start_0ea34b2b", "start_de491768"];

    const identifiers = (version: string | null, settings: Files = {}, files: Files = { "a.rpy": script }) => {
        const { project, script: opened } = open({ ...files, ...settings });
        project.engineVersion = version === null ? null : EngineVersion.parse(version);
        return dialogueIdentifiers(opened, new Set(), identifierRules(project, opened));
    };

    it("includes voice lines in translation IDs up to 8.5.0", () => {
        for (const version of ["7.5.3", "8.0.3", "8.5.0"]) expect(identifiers(version)).to.deep.equal(withVoice);
    });

    it("counts only dialogue lines after 8.5.0", () => {
        for (const version of ["8.5.1", "8.6.2", null]) expect(identifiers(version)).to.deep.equal(onlySay);
    });

    it("respects config.tlid_only_considers_say", () => {
        const setting = "python early:\n    config.tlid_only_considers_say = False\n";
        expect(identifiers("8.6.2", { "0.rpy": setting })).to.deep.equal(withVoice);
        expect(identifiers("8.6.2", { "0.rpy": "define config.tlid_only_considers_say = False\n" })).to.deep.equal(withVoice);
        expect(identifiers("8.5.3", { "0.rpy": setting })).to.deep.equal(onlySay);
    });

    it("ignores late config assignments", () => {
        expect(identifiers("8.6.2", { "0.rpy": "init python:\n    config.tlid_only_considers_say = False\n" })).to.deep.equal(onlySay);
        expect(identifiers("8.6.2", { "b.rpy": "python early:\n    config.tlid_only_considers_say = False\n" })).to.deep.equal(onlySay);
    });

    it("munges private names according to version rules", () => {
        const files = { "my script-1.rpy": 'label start:\n    "Interpolated [__n] here."\n    "Bare __n here."\n    __e "Who is munged."\n' };
        const setting = "define config.munge_in_strings = False\n";
        const onlyInBrackets = ["start_bfe6361d", "start_9d609ccf", "start_eb0d8851"];
        const everywhere = ["start_bfe6361d", "start_8a76983a", "start_eb0d8851"];
        expect(identifiers("8.2.3", {}, files)).to.deep.equal(onlyInBrackets);
        expect(identifiers("8.3.7", {}, files)).to.deep.equal(everywhere);
        expect(identifiers("8.6.2", { "01compat.rpy": setting }, files)).to.deep.equal(onlyInBrackets);
        expect(identifiers("8.6.2", { "zz.rpy": setting }, files)).to.deep.equal(everywhere);
    });
});

describe("legacy compatibility config flags", () => {
    const errors = (files: Files, buildVersion: string | null = null) => {
        const { project, script } = open(files);
        project.engineVersion = EngineVersion.parse("8.6.2");
        project.buildVersion = buildVersion === null ? null : EngineVersion.parseTuple(buildVersion);
        return [...project.problems(script.path), ...versionProblems(project, script)].map(({ code }) => code);
    };
    const define = (name: string) => `define config.${name} = True\n`;
    const early = (name: string) => `python early:\n    config.${name} = True\n`;
    const init = (name: string) => `init python:\n    config.${name} = True\n`;

    it("honors allow_duplicate_labels set in an earlier file", () => {
        const labels = { "m.rpy": "label a:\n    pass\nlabel a:\n    pass\n" };
        const reported = ["duplicate-label", "duplicate-label"];
        expect(errors(labels)).to.deep.equal(reported);
        for (const setting of [define, early]) {
            expect(errors({ ...labels, "a.rpy": setting("allow_duplicate_labels") })).to.deep.equal([]);
            expect(errors({ ...labels, "z.rpy": setting("allow_duplicate_labels") })).to.deep.equal(reported);
        }
        expect(errors({ ...labels, "a.rpy": init("allow_duplicate_labels") })).to.deep.equal(reported);
        const between = `label a:\n    pass\n${define("allow_duplicate_labels")}label a:\n    pass\n`;
        expect(errors({ "m.rpy": between })).to.deep.equal([]);
        expect(errors({ "m.rpy": labels["m.rpy"] + define("allow_duplicate_labels") })).to.deep.equal(reported);
        expect(errors({ ...labels, "z.rpy": init("ignore_duplicate_labels") })).to.deep.equal([]);
    });

    it("honors keyword_after_python set in an earlier file", () => {
        const screen = { "m.rpy": "screen s():\n    button:\n        $ a = 1\n        action Return(a)\n" };
        expect(errors(screen)).to.deep.equal(["late-property"]);
        expect(errors({ ...screen, "a.rpy": define("keyword_after_python") })).to.deep.equal([]);
        expect(errors({ ...screen, "z.rpy": define("keyword_after_python") })).to.deep.equal(["late-property"]);
        expect(errors({ "m.rpy": define("keyword_after_python") + screen["m.rpy"] })).to.deep.equal([]);
        expect(errors({ "m.rpy": screen["m.rpy"] + define("keyword_after_python") })).to.deep.equal(["late-property"]);
        expect(errors(screen, "(7, 2, 0)")).to.deep.equal([]);
        expect(errors(screen, "(8, 2, 0)")).to.deep.equal(["late-property"]);
    });

    it("does not flag Python f-strings or dicts in text displayables as text tags", () => {
        const { project, script } = open(
            ["screen s(shader, feature):", '    text f"{shader}"', "    text str({feature: 1})", '    text "{shader=foo}"', ""].join("\n")
        );
        project.engineVersion = EngineVersion.parse("8.2.0");
        const found = versionProblems(project, script);
        expect(found).to.have.length(1);
        expect(found[0].start.line).to.equal(3);
    });

    it("reads load-time config flags outside init blocks", () => {
        const none = { "m.rpy": "translate None a_12345678:\n    pass\n" };
        expect(errors({ ...none, "z.rpy": "define config.check_translate_none = False\n" })).to.deep.equal([]);
        expect(errors({ ...none, "z.rpy": "init python:\n    config.check_translate_none = False\n" })).to.deep.equal(["engine-version"]);
        expect(errors(none, "(8, 5, 2)")).to.deep.equal([]);

        const conflict = { "m.rpy": "transform a:\n    xalign 0.5 xpos 5\n" };
        expect(errors(conflict)).to.deep.equal([]);
        expect(errors({ ...conflict, "z.rpy": define("check_conflicting_properties") })).to.deep.equal(["property-conflict"]);

        const positional = { "m.rpy": "transform a(b, /):\n    pass\n" };
        expect(errors({ ...positional, "z.rpy": early("atl_pos_only") })).to.deep.equal([]);
        expect(errors({ ...positional, "a.rpy": define("atl_pos_only") })).to.deep.equal(["engine-version"]);
    });

    it("discovers images in config.image_directories", () => {
        const images = (settings: string, version: string) => {
            const { project } = open(`${settings}label a:\n    show eileen\n    show lucy\n    show mary\n`);
            project.engineVersion = EngineVersion.parse(version);
            for (const name of ["images/eileen.png", "art/lucy.png", "more/deep/mary.png"]) project.addFile(name, `/game/${name}`);
            return [...project.imageNames.keys()].sort();
        };
        expect(images("", "8.6.2")).to.deep.equal(["eileen"]);
        expect(images('define config.images_directory = "art"\n', "8.4.1")).to.deep.equal(["lucy"]);
        expect(images('define config.images_directory = "art"\n', "8.6.2")).to.deep.equal(["eileen", "lucy"]);
        expect(images('define config.image_directories = [ "art", "more/" ]\n', "8.6.2")).to.deep.equal(["lucy", "mary"]);
        expect(images('define config.image_directories += [ "more" ]\n', "8.6.2")).to.deep.equal(["eileen", "mary"]);
        expect(images("define config.images_directory = None\n", "8.4.1")).to.deep.equal([]);
    });

    it("distinguishes dict keys from variables in interpolation", () => {
        const uses = (version: string, settings = "") => {
            const { project, path, position } = open({
                "a.rpy": 'default mon^ey = "gold"\nlabel a:\n    "[player[money]] [money]"\n',
                "b.rpy": settings,
            });
            project.engineVersion = EngineVersion.parse(version);
            return project.references(path, position, false).length;
        };
        expect(uses("8.1.3")).to.equal(1);
        expect(uses("8.2.0")).to.equal(2);
        expect(uses("8.6.2", "define config.interpolate_exprs = False\n")).to.equal(1);
        expect(uses("8.6.2", 'define config.interpolate_exprs = "fallback"\n')).to.equal(2);
        expect(uses("8.6.2", "define config.script_version = (8, 0, 3)\n")).to.equal(1);
    });

    it("flags non-constant f-strings after Python code in screens", () => {
        const { project, script } = open('screen s():\n    vbox:\n        $ x = 1\n        style_prefix f"{x}"\n');
        expect(versionProblems(project, script).map(({ code }) => code)).to.include("late-property");
    });

    it("checks displayable properties inside screen if blocks and prefixed monologue strings", () => {
        const { project, script } = open("screen s(flag):\n    bar:\n        if flag:\n            thumb_align 0.5\n");
        project.engineVersion = EngineVersion.parse("8.3.7");
        expect(versionProblems(project, script).map(({ code }) => code)).to.include("engine-version");

        const mono = open('label a:\n    r"""\n    One\n\n    Two\n    """ id mono_id\n');
        mono.project.engineVersion = EngineVersion.parse("8.3.4");
        expect(versionProblems(mono.project, mono.script).map(({ code }) => code)).to.include("engine-version");
    });

    it("applies rpy monologue none only to statements after the directive", () => {
        const preceding = open('label a:\n    r"""\n    One\n\n    Two\n    """ id mono_id\nrpy monologue none\n');
        preceding.project.engineVersion = EngineVersion.parse("8.3.4");
        expect(versionProblems(preceding.project, preceding.script).map(({ code }) => code)).to.include("engine-version");

        const following = open('rpy monologue none\nlabel a:\n    r"""\n    One\n\n    Two\n    """ id mono_id\n');
        following.project.engineVersion = EngineVersion.parse("8.3.4");
        expect(versionProblems(following.project, following.script)).to.deep.equal([]);

        const single = open('rpy monologue single\nlabel a:\n    """\n    One\n    Two\n    """ id mono_id\n');
        single.project.engineVersion = EngineVersion.parse("8.3.4");
        expect(versionProblems(single.project, single.script).map(({ code }) => code)).to.include("engine-version");

        const doubleMode = open('label a:\n    """\n    One\n    Two\n    """ id mono_id\n');
        doubleMode.project.engineVersion = EngineVersion.parse("8.3.4");
        expect(versionProblems(doubleMode.project, doubleMode.script)).to.deep.equal([]);
    });

    it("keeps call-from out of global label scoping and detects multiline header at transform", () => {
        const callFrom = open("label a:\n    call b from ret\nlabel a.sub:\n    pass\n");
        callFrom.project.engineVersion = EngineVersion.parse("8.4.0");
        expect(versionProblems(callFrom.project, callFrom.script)).to.deep.equal([]);

        const multi = open('screen s():\n    text (\n        "hi"\n    ) at transform:\n        alpha 0.5\n');
        multi.project.engineVersion = EngineVersion.parse("8.0.3");
        expect(versionProblems(multi.project, multi.script).map(({ code }) => code)).to.include("engine-version");
    });

    it("ignores commented strings in config lists and honors append/extend", () => {
        const { project } = open(
            [
                "define config.image_directories = [",
                '    "art", # "commented_dir"',
                "]",
                "init python:",
                '    config.image_directories.append("extra")',
                '    config.audio_directories.extend(["sfx", "bgm"])',
                "",
            ].join("\n")
        );
        project.engineVersion = EngineVersion.parse("8.6.2");
        expect(project.mediaDirectories("image")).to.deep.equal(["art/", "extra/"]);
        expect(project.mediaDirectories("audio")).to.deep.equal(["audio/", "sfx/", "bgm/"]);
    });

    it("reads config flags from init python in config and define store.config", () => {
        const { project } = open('define store.config.image_directories = ["art"]\ninit python in config:\n    audio_directories = ["sfx"]\n');
        project.engineVersion = EngineVersion.parse("8.6.2");
        expect(project.mediaDirectories("image")).to.deep.equal(["art/"]);
        expect(project.mediaDirectories("audio")).to.deep.equal(["sfx/"]);
    });

    it("does not map Ren'Py 7.9+ onto 8.4+ feature versions", () => {
        expect(EngineVersion.parse("7.8.0")!.isBefore("8.4.0")).to.equal(true);
        expect(EngineVersion.parse("7.9.0")!.isBefore("8.4.0")).to.equal(true);
    });
});
