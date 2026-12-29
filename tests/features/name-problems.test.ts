import { expect } from "chai";

import { Project } from "src/analysis/project";
import { CheckSettings, defaultChecks, nameProblems, withTabLevel } from "src/features/name-problems";
import { EngineVersion } from "src/parser/engine-version";

import { Files, open } from "../scripts";

function found(files: Files | string, settings: Partial<CheckSettings> = {}, configure: (project: Project) => void = () => {}): string[] {
    const { project, script } = open(files);
    configure(project);
    const { source } = script.document;
    return nameProblems(project, script, { ...defaultChecks, ...settings }).map(({ start, end, code }) => {
        const text = source.slice(script.document.offsetAt(start), script.document.offsetAt(end));
        return `${start.line + 1}: ${text} (${code})`;
    });
}

describe("name checks", () => {
    it("flags undefined persistent attributes", () => {
        const source = "label a:\n    if persistent.seen and persistent.typo.x and store.persistent.typo:\n        'You [persistent.typo]'\n";
        const typos = ["2: typo (undefined-variable)", "2: typo (undefined-variable)", "3: typo (undefined-variable)"];
        expect(found({ "a.rpy": source, "b.rpy": "default persistent.seen = False\n" })).to.deep.equal(typos);
        expect(found({ "a.rpy": source, "b.rpy": "label b:\n    $ persistent.seen = True\n" })).to.deep.equal(typos);
        expect(found({ "a.rpy": source, "b.rpy": "screen b:\n    key 'a' action ToggleField(persistent, 'seen')\n" })).to.deep.equal(typos);
        expect(found({ "a.rpy": source, "b.rpy": "init python:\n    setattr(persistent, 'seen', 1)\n" })).to.deep.equal(typos);
        expect(found(source, { warnOnUndefinedPersistents: false })).to.deep.equal([]);
        expect(found(source, {}, (project) => (project.hasHiddenScripts = true))).to.deep.equal([]);
        expect(found("label a:\n    $ persistent._clear()\n")).to.deep.equal([]);
        expect(found('init python:\n    x = hasattr(persistent, "maybe") and getattr(persistent, "maybe", None)\n')).to.deep.equal([]);
    });

    it("flags undefined store variables", () => {
        const source = "init python:\n    def a(self):\n        store.points += store.typo + renpy.store.typo\n        return self.store.x, typo\n";
        const typos = ["3: typo (undefined-variable)", "3: typo (undefined-variable)"];
        expect(found(source)).to.deep.equal(typos);
        expect(found({ "a.rpy": source, "b.rpy": "default typo = 1\n" })).to.deep.equal([]);
        expect(found({ "a.rpy": source, "b.rpy": "label b:\n    $ typo = 1\n" })).to.deep.equal([]);
        expect(found({ "a.rpy": source, "b.rpy": "screen b:\n    key 'a' action SetVariable('typo', 1)\n" })).to.deep.equal([]);
        expect(found({ "a.rpy": source, "b.rpy": "init python in typo:\n    x = 1\n" })).to.deep.equal([]);
        expect(found(source, { warnOnUndefinedStoreVariables: false })).to.deep.equal([]);
        expect(found("$ a = (store.build, store.nvl_list, store.audio, store.easeinleft, store.main_menu, store.renpy, store.len)\n")).to.deep.equal(
            []
        );
    });

    it("flags reserved Python and Ren'Py names", () => {
        const source = "default id = 1\ndefine _mine = 1\ndefault 1st = 2\ndefine store.max = 3\ndefault gui.id = 1\n";
        expect(found(source)).to.deep.equal([
            "1: id (reserved-name)",
            "2: _mine (reserved-name)",
            "3: 1st (reserved-name)",
            "4: max (reserved-name)",
        ]);
        expect(found(source, { warnOnReservedVariableNames: false })).to.have.length(2);
        expect(found(source, { warnOnInvalidVariableNames: false })).to.have.length(2);
        const valid = "define _scene_show_hide_transition = None\ndefault über = 1\ndefine ÜBER = 1\ndefault ídolo = 1\ndefault __private = 1\n";
        expect(found(valid)).to.deep.equal([]);
        expect(found("default file = 1\n")).to.deep.equal([]);
        expect(found("default file = 1\n", {}, (project) => (project.engineVersion = EngineVersion.parse("7.5.0")))).to.have.length(1);
    });

    it("flags obsolete engine APIs", () => {
        const source =
            "image a = im.Blur('a.png', 2)\nimage b = im.Data(b'', 'a.png')\nscreen c:\n    default tt = Tooltip('')\n    text ui.adjustment()\n";
        expect(found(source)).to.deep.equal(["1: im.Blur (obsolete)", "4: Tooltip (obsolete)"]);
        expect(found({ "a.rpy": source, "b.rpy": "init python:\n    class Tooltip(object):\n        pass\n" })).to.deep.equal([
            "1: im.Blur (obsolete)",
        ]);
        expect(found(source, { warnOnObsoleteMethods: false })).to.deep.equal([]);
    });

    it("flags reserved script filenames", () => {
        const name = (path: string, source = "label a:\n    pass\n") => found({ [path]: source });
        expect(name("game/00a.rpy")).to.deep.equal(["1: label a: (file-name)"]);
        expect(name("game/_a.rpy")).to.have.length(1);
        expect(name("game/01a.rpy")).to.deep.equal([]);
        expect(name("game/été.rpy")).to.deep.equal([]);
        expect(name("game/00a.rpy", "# @renpy-filename: ignore\n")).to.deep.equal([]);
        expect(found({ "00a.rpy": "" }, { warnOnInvalidFilenameIssues: "Disabled" })).to.deep.equal([]);
        const { project, script } = open({ "00a.rpy": "" });
        expect(nameProblems(project, script, { ...defaultChecks, warnOnInvalidFilenameIssues: "Warning" })[0].severity).to.equal("warning");
    });

    it("skips checks on engine scripts", () => {
        expect(found({ "00a.rpy": "default _a = im.Blur('a')\n" }, {}, (project) => (project.isEngine = true))).to.deep.equal([]);
    });

    it("applies configured severity to tab indentation", () => {
        const { project, script } = open("label a:\n\tpass\n    jump\ta\n");
        const levels = (level: CheckSettings["warnOnIndentationAndSpacingIssues"]) =>
            withTabLevel(project.problems(script.path), script, level)
                .filter(({ code }) => code === "tab")
                .map(({ start, severity }) => `${start.line + 1} ${severity}`);
        expect(levels("Error")).to.deep.equal(["2 error", "3 error"]);
        expect(levels("Warning")).to.deep.equal(["2 warning", "3 error"]);
        expect(levels("Disabled")).to.deep.equal(["3 error"]);
    });
});
