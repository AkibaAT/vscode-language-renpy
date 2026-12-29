import { expect } from "chai";

import { Project } from "src/analysis/project";
import { callNodeAt, incomingCalls, outgoingCalls } from "src/features/calls";
import { referenceLenses, speakerHints } from "src/features/code-lens";
import { toMarkdown } from "src/features/engine-reference";
import { hover } from "src/features/hover";
import { auditMedia, fileLinks } from "src/features/media";
import { labelAtLine, outline, OutlineEntry } from "src/features/outline";
import { semanticTokens, tokenModifiers, tokenTypes } from "src/features/semantic-tokens";
import { signature } from "src/features/signature";
import { folds, selectionRanges } from "src/features/structure";
import { dialogueIdentifiers, identifierRules, translationCoverage } from "src/features/translations";

import { Files, open } from "../scripts";

const TRACK = [
    "define tracks.calm = 1",
    "python early:",
    "    def parse_track(l):",
    '        """',
    "        Plays a track.",
    "",
    "        Args:",
    "            track (tracks): What to play.",
    "        Keyword Args:",
    "            fade (float): Seconds to fade for,",
    "                from silence.",
    '        """',
    '    renpy.register_statement("track", parse=parse_track)',
    "label a:",
    "    ",
].join("\n");

function hoverText(files: Files | string): string {
    const { project, script, position } = open(files);
    return hover(project, script, position)?.markdown ?? "";
}

/** The signature, with the active parameter in angle brackets. */
function signatureText(source: string): string | null {
    const { project, script, position } = open(source);
    const found = signature(project, script, position);
    if (!found) return null;
    const active = found.active === null ? undefined : found.parameters[found.active];
    return active
        ? `${found.label.slice(0, active.start)}<${found.label.slice(active.start, active.end)}>${found.label.slice(active.end)}`
        : found.label;
}

function tokens(source: string): string[] {
    const { project, script } = open(source);
    const lines = source.split("\n");
    const data = semanticTokens(project, script);
    const found: string[] = [];
    let line = 0;
    let character = 0;
    for (let at = 0; at < data.length; at += 5) {
        character = data[at] === 0 ? character + data[at + 1] : data[at + 1];
        line += data[at];
        const modifiers = tokenModifiers.filter((_, bit) => data[at + 4] & (1 << bit));
        found.push([lines[line].slice(character, character + data[at + 2]), tokenTypes[data[at + 3]], ...modifiers].join(" "));
    }
    return found;
}

describe("hover", () => {
    it("displays declaration signature, comment, and location", () => {
        const text = hoverText({ "a.rpy": "label a:\n    $ po^ints += 1\n", "b.rpy": "# The score.\ndefault points = 0\n" });
        expect(text).to.equal("```renpy\ndefault points = 0\n```\n\nThe score.\n\nDefined in b.rpy, line 2");
    });

    it("displays docstrings, character names, and image paths", () => {
        expect(hoverText('init python:\n    def f(a):\n        """Adds."""\n        pass\nlabel a:\n    $ ^f(1)\n'))
            .to.include("def f(a)")
            .and.include("Adds.");
        expect(hoverText('define e = Character(_("Eileen"))\nlabel a:\n    ^e "Hi"\n')).to.include("Speaks as **Eileen**");
        const { project, script, position } = open("label a:\n    show ro^om\n");
        project.addFile("images/room.png", "/game/images/room.png");
        expect(hover(project, script, position)!.markdown).to.include("Defined by the file room.png");
    });

    it("displays inherited members on hover", () => {
        const code =
            "init python:\n    class A:\n        def go(self, far):\n            '''Moves.'''\n            self.at = far\n    class B(A): pass\ndefault b = B()\n";
        expect(hoverText(`${code}$ b.g^o(1)\n`))
            .to.contain("def go(self, far)")
            .and.to.contain("Moves.");
        expect(hoverText(`${code}$ b.a^t\n`)).to.contain("First assigned in a.rpy, line 5");
    });

    it("displays docs for built-in and custom statements", () => {
        expect(hoverText("label a:\n    $ renpy.pau^se(1)\n")).to.include("def renpy.pause(");
        expect(hoverText(`${TRACK}tr^ack tracks.calm\n`))
            .to.include("Plays a track.")
            .and.include("`fade` (float): Seconds to fade for, from silence.");
        expect(toMarkdown("See :func:`renpy.show`::\n\n    show x\n\nDone.")).to.equal("See `renpy.show`:\n\n```renpy\n\n    show x\n\n```\nDone.");
    });

    it("appends engine documentation for overridden config variables and ignores import renpy shadowing", () => {
        const configHover = hoverText('define config.name = "My VN"\nlabel a:\n    $ x = config.na^me\n');
        expect(configHover).to.include('define config.name = "My VN"').and.include("config.name");
        expect(configHover).to.include("---");

        const { project, script, position } = open("init python:\n    import renpy\nlabel a:\n    $ ren^py.pause(1)\n");
        expect(project.definition(script.path, position)).to.deep.equal([]);
    });
});

describe("signature help", () => {
    it("tracks active positional and keyword arguments", () => {
        const code = "init python:\n    def f(a, b=(1, 2), *rest, c=None):\n        pass\nlabel a:\n    $ f(";
        expect(signatureText(`${code}^)\n`)).to.equal("f(<a>, b=(1, 2), *rest, c=None)");
        expect(signatureText(`${code}g(1, 2), "x, y", ^)\n`)).to.equal("f(a, b=(1, 2), <*rest>, c=None)");
        expect(signatureText(`${code}1, c=^)\n`)).to.equal("f(a, b=(1, 2), *rest, <c=None>)");
    });

    it("provides signatures for classes, screens, labels, and engine APIs", () => {
        const hero =
            "init python:\n    class Hero:\n        def __init__(self, name):\n            pass\n        def heal(self, by):\n            pass\ndefault h = Hero(1)\n";
        expect(signatureText(`${hero}label a:\n    $ x = Hero(^)\n`)).to.equal("Hero(<name>)");
        expect(signatureText(`${hero}label a:\n    $ h.heal(^)\n`)).to.equal("h.heal(<by>)");
        expect(signatureText("screen s(title):\n    pass\nlabel a:\n    show screen s(^)\n")).to.equal("s(<title>)");
        expect(signatureText("label a(x, y):\n    call a(1, ^)\n")).to.equal("a(x, <y>)");
        expect(signatureText("label a:\n    $ renpy.pause(^)\n")).to.match(/^renpy\.pause\(</);
    });

    it("omits self only for bound method calls", () => {
        const code = [
            "init python:",
            "    class A:",
            "        def go(self, far): pass",
            "        @staticmethod",
            "        def make(kind): pass",
            "        @classmethod",
            "        def all(cls, limit): pass",
            "    class B(A):",
            "        def go(self, far, fast):",
            "            ",
        ].join("\n");
        expect(signatureText(`${code}super().go(^)\n`)).to.equal("go(<far>)");
        expect(signatureText(`${code}self.go(^)\n`)).to.equal("self.go(<far>, fast)");
        expect(signatureText(`${code}pass\n$ A.go(^)\n`)).to.equal("A.go(<self>, far)");
        expect(signatureText(`${code}pass\n$ A().go(^)\n`)).to.equal("go(<far>)");
        expect(signatureText(`${code}pass\n$ B.make(^)\n`)).to.equal("B.make(<kind>)");
        expect(signatureText(`${code}pass\n$ B.all(^)\n`)).to.equal("B.all(<limit>)");
        expect(signatureText(`${code}pass\n$ b = B()\n$ b.make(^)\n`)).to.equal("b.make(<kind>)");
    });

    it("provides signatures for custom registered statements", () => {
        expect(signatureText(`${TRACK}track ^\n`)).to.equal("track <track: tracks> fade float");
        expect(signatureText(`${TRACK}track tracks.calm fade ^\n`)).to.equal("track track: tracks <fade float>");
    });

    it("does not highlight keyword-only parameters as positional", () => {
        const kw = open("init python:\n    def f(a, *, b=1):\n        pass\n    f(1, ^)\n");
        expect(signature(kw.project, kw.script, kw.position)?.active).to.equal(null);

        const named = open("init python:\n    def f(a, *, b=1):\n        pass\n    f(1, b=^)\n");
        expect(signature(named.project, named.script, named.position)?.active).to.equal(2);
    });
});

describe("semantic tokens", () => {
    it("classifies semantic token types", () => {
        const source = 'define e = Character("E")\nlabel a(x):\n    e "Hi [x]"\n    show eileen happy\n    jump a\n    $ renpy.pause(1)\n';
        expect(tokens(source)).to.deep.equal([
            "e variable definition",
            "Character function defaultLibrary",
            "a label definition",
            "x parameter definition",
            "e variable",
            "x parameter",
            "eileen enum",
            "happy enum",
            "a label",
            "renpy namespace defaultLibrary",
            "pause function defaultLibrary",
        ]);
    });

    it("classifies member semantic token types", () => {
        const code =
            "init python:\n    class A:\n        def go(self):\n            self.at = 1\n    def f(x):\n        x.y = 1\n$ a = A()\n$ a.go(a.at)\n";
        const found = tokens(code);
        expect(found).to.include.members(["go method definition", "self parameter", "at property", "go method"]);
        expect(found.filter((token) => token.startsWith("y "))).to.deep.equal([]);
    });

    it("highlights custom registered statements as keywords", () => {
        expect(tokens(`${TRACK}track tracks.calm\n`)).to.include("track keyword");
    });

    it("respects requested semantic token line range", () => {
        const { project, script } = open("label a:\n    jump b\nlabel b:\n    jump a\n");
        expect(semanticTokens(project, script, 1, 2)).to.deep.equal([1, 9, 1, 0, 0, 1, 6, 1, 0, 1]);
    });
});

describe("outline", () => {
    it("nests outline symbols hierarchically", () => {
        const source =
            "init python:\n    class A:\n        def m(self):\n            pass\n    def f():\n        pass\nlabel a:\n    label .b:\n        pass\n    menu c:\n        'x':\n            pass\nimage eileen happy = 'x'\n";
        const { project, script } = open(source);
        const show = ({ name, kind, children }: OutlineEntry): string =>
            `${kind} ${name}${children.length > 0 ? ` (${children.map(show).join(", ")})` : ""}`;
        expect(outline(project, script).map(show)).to.deep.equal([
            "class A (function m)",
            "function f",
            "label a (label a.b, menu c)",
            "image eileen happy",
        ]);
        const nested = open("init python in x:\n    class A:\n        class B:\n            def m(self): pass\n        def n(self): pass\n");
        expect(outline(nested.project, nested.script).map(show)).to.deep.equal(["class A (class B (function m), function n)"]);
    });

    it("resolves global and local labels at a given line", () => {
        const source = [
            "label start:",
            '    "hello"',
            "    label .intro:",
            "        pass",
            "label chapter1:",
            "    if True:",
            "        label .nested:",
            "            pass",
        ].join("\n");
        const { script } = open(source);
        expect(labelAtLine(script, 0)).to.equal("start");
        expect(labelAtLine(script, 1)).to.equal(null);
        expect(labelAtLine(script, 2)).to.equal("start.intro");
        expect(labelAtLine(script, 4)).to.equal("chapter1");
        expect(labelAtLine(script, 6)).to.equal("chapter1.nested");
    });

    it("keeps Python function outline ranges intact across unindented multiline strings", () => {
        const source = [
            "init python:",
            "    def greet():",
            '        text = """',
            "not indented",
            '"""',
            "        return text",
            "    def other():",
            "        return 1",
        ].join("\n");
        const { project, script } = open(source);
        const entries = outline(project, script);
        expect(entries.map(({ name, start, end }) => [name, start.line, end.line])).to.deep.equal([
            ["greet", 1, 5],
            ["other", 6, 7],
        ]);
    });
});

describe("calls", () => {
    it("builds incoming and outgoing call hierarchy", () => {
        const source =
            'label a:\n    pass\n    jump b\nscreen s():\n    textbutton "x" action Jump("b")\nlabel ^b:\n    call screen s\n    call a from _call_a\n    jump c\nlabel c:\n    pass\n';
        const { project, script, position } = open(source);
        const node = callNodeAt(project, script, position)!;
        expect(node.name).to.equal("b");
        expect(incomingCalls(project, node.key).map((edge) => edge.node.name)).to.deep.equal(["a", "s"]);
        expect(outgoingCalls(project, node.key).map((edge) => edge.node.name)).to.deep.equal(["s", "a", "c"]);
    });
});

describe("lenses and hints", () => {
    it("computes reference count code lenses", () => {
        const { project, script } = open("label a:\n    jump a\n    call a from _call_a\nscreen s():\n    pass\n");
        const lenses = referenceLenses(project, script).map(({ label, references }) => [label, references.length]);
        expect(lenses).to.deep.equal([
            ["a", 2],
            [null, 0],
        ]);
    });

    it("shows speaker inlay hints when name differs from variable", () => {
        const { project, script } = open(
            'define e = Character("Eileen")\ndefine lucy = Character("Lucy")\nlabel a:\n    e happy "Hi"\n    lucy "Hi"\n'
        );
        expect(speakerHints(project, script, 0, 10)).to.deep.equal([{ line: 3, character: 5, name: "Eileen" }]);
    });
});

describe("structure", () => {
    it("folds blocks, long statements, comments and regions", () => {
        const { script } = open("# one\n# two\nlabel a:\n    $ x = [\n        1,\n    ]\n    pass\n\n# region r\ndefine y = 1\n# endregion\n");
        const found = folds(script).map(({ startLine, endLine, kind }) => [startLine, endLine, kind]);
        expect(found).to.have.deep.members([
            [2, 6, null],
            [3, 5, null],
            [0, 1, "comment"],
            [8, 10, "region"],
        ]);
    });

    it("expands selection ranges outward", () => {
        const { script, position } = open("label a:\n    if x:\n        jump o^ne\n        pass\n    pass\n");
        const { document } = script;
        const texts = selectionRanges(script, position).map(({ start, end }) =>
            document.source.slice(document.offsetAt(start), document.offsetAt(end))
        );
        expect(texts.slice(0, 4)).to.deep.equal(["one", "jump one", "jump one\n        pass", "if x:\n        jump one\n        pass"]);
        expect(texts[texts.length - 1]).to.equal(document.source);
    });
});

describe("media", () => {
    function withFiles(source: string, files: string[]): { project: Project; script: ReturnType<typeof open>["script"] } {
        const { project, script } = open(source);
        files.forEach((name) => project.addFile(name, `/game/${name}`));
        return { project, script };
    }

    it("resolves document links using engine searchpath", () => {
        const { project, script } = withFiles('image a = "a.png"\ndefine m = "<loop 2>audio/m.ogg"\ndefine n = "no.png"\n', [
            "images/a.png",
            "audio/m.ogg",
        ]);
        expect(fileLinks(project, script).map(({ name }) => name)).to.deep.equal(["images/a.png", "audio/m.ogg"]);
    });

    it("resolves asset paths case-insensitively like Ren'Py's loader", () => {
        const { project, script } = withFiles('image bg = "Images/BG.png"\n', ["images/bg.png"]);
        expect(fileLinks(project, script).map(({ name }) => name)).to.deep.equal(["images/bg.png"]);
        const report = auditMedia(project);
        expect(report.missing).to.deep.equal([]);
        expect(report.unused).to.deep.equal([]);
    });

    it("detects missing and unused media assets", () => {
        const source = [
            'image a = "a.png"',
            "label a:",
            "    show eileen happy",
            "    play music theme",
            '    # "commented.png"',
            '    $ x = 1 # "inline_comment.png"',
            '    $ f = "DejaVuSans.ttf"',
            'screen s():\n    add Frame(["gui/x.png", "a.png"])',
        ].join("\n");
        const { project } = withFiles(source, ["images/eileen happy.png", "images/spare.png", "audio/theme.ogg"]);
        const report = auditMedia(project);
        expect(report.missing.map(({ asset }) => asset)).to.deep.equal(["a.png", "gui/x.png", "a.png"]);
        expect(report.unused).to.deep.equal([{ name: "images/spare.png", path: "/game/images/spare.png", kind: "image", hasUsedCounterpart: false }]);
        project.addFile("images/a.png", "/game/images/a.png");
        expect(auditMedia(project).missing).to.deep.equal([]);
    });
});

describe("translations", () => {
    // Identifiers computed by Ren'Py 8.5.3.
    it("computes Ren'Py translation IDs", () => {
        const { project, script } = open(
            "label start:\n    \"It's only when I hear the sounds of shuffling feet and supplies being put away that I realize that the lecture's over.\"\n"
        );
        expect(dialogueIdentifiers(script, new Set(), identifierRules(project, script))).to.deep.equal(["start_915cb944"]);
    });

    it("splits monologues in the chosen mode", () => {
        const text = '    """\n    One\n    Two.\n\n    Three.\n    """\n';
        const whole = '    """\n    One.\n\n    Two.\n    """\n';
        const { project, script } = open(
            `rpy monologue single\nlabel start:\n${text}rpy monologue none\nlabel more:\n${whole}rpy monologue double\nlabel last:\n${text}`
        );
        const identifiers = dialogueIdentifiers(script, new Set(), identifierRules(project, script));
        expect(identifiers).to.deep.equal(["start_9e939a27", "start_d2d50c6e", "start_6bed68d7", "more_beef40b0", "last_f0154898", "last_6bed68d7"]);
    });

    it("counts duplicate and translated entries", () => {
        const { project, script } = open('label a:\n    "Hi"\n    "Hi"\n');
        const [first, second] = dialogueIdentifiers(script, new Set(), identifierRules(project, script));
        expect(second).to.equal(`${first}_1`);
        project.load([["b.rpy", `translate french ${first}:\n    "Salut"\n`]]);
        const coverage = translationCoverage(project);
        expect(coverage.total).to.equal(2);
        expect(coverage.languages).to.deep.equal([{ language: "french", translated: 1, missing: [second] }]);
        expect(coverage.entries).to.deep.equal({
            [second]: { id: second, path: "a.rpy", line: 2, who: null, prefix: "", text: "Hi", code: '"Hi"' },
        });
    });
});
