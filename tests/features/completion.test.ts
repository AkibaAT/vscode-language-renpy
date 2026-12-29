import { expect } from "chai";

import { complete } from "src/features/completion";

import { Files, open } from "../scripts";

function completions(files: Files | string, media: string[] = []): string[] {
    const { project, script, position } = open(files);
    media.forEach((name) => project.addFile(name, `/game/${name}`));
    return complete(project, script, position)?.items.map(({ label }) => label) ?? [];
}

/** The text that accepting a completion replaces. */
function replaced(source: string): string {
    const { project, script, position } = open(source);
    const list = complete(project, script, position)!;
    return script.document.source.slice(list.start, script.document.offsetAt(position));
}

const STORY = 'define e = Character("Eileen", image="eileen")\nimage eileen happy = "a.png"\nimage eileen sad hat = "b.png"\ndefault points = 0\n';

describe("completion", () => {
    it("suggests keywords and characters at statement start", () => {
        const items = completions(`${STORY}label a:\n    ^\n`);
        expect(items).to.include.members(["e", "jump", "show", "play music"]);
        expect(items).to.not.include("points");
    });

    it("suggests labels after jump and call", () => {
        const labels = "label start:\n    pass\nlabel .inner:\n    pass\nlabel end:\n    jump ^\n";
        expect(completions(labels)).to.include.members(["start", "start.inner", "end", "expression"]);
        expect(completions("label start:\n    jump .^\nlabel .inner:\n    pass\n")).to.include(".inner");
        expect(completions("label ch1.s1:\n    jump .^\nlabel ch1.s2:\n    pass\n")).to.include(".s2");
        expect(replaced("label start:\n    jump start.in^\n")).to.equal("start.in");
    });

    it("suggests image tags and valid attributes", () => {
        expect(completions(`${STORY}label a:\n    show ^\n`)).to.include.members(["eileen happy", "eileen sad hat", "eileen"]);
        const attributes = completions(`${STORY}label a:\n    show eileen sad ^\n`);
        expect(attributes).to.include.members(["hat", "at", "with"]);
        expect(attributes).to.not.include("happy");
        expect(completions(`${STORY}label a:\n    e ^\n`)).to.have.members(["happy", "sad", "hat"]);
        expect(completions("label a:\n    show ^\n", ["images/bg room.png"])).to.include("bg room");
    });

    it("suggests layeredimage attributes", () => {
        const image = "layeredimage amy:\n    group face:\n        attribute happy\n        attribute cross default\nlabel a:\n    show amy ^\n";
        expect(completions(image)).to.include.members(["happy", "cross"]);
    });

    it("suggests valid clause arguments", () => {
        const start = `${STORY}transform bounce:\n    pass\nlabel a:\n    `;
        expect(completions(`${start}show eileen happy at ^\n`)).to.include.members(["bounce", "left"]);
        expect(completions(`${start}show eileen happy at ^\n`)).to.not.include("points");
        expect(completions(`${start}with ^\n`)).to.include.members(["dissolve", "easeinright", "slideup"]);
        expect(completions(`${start}show eileen onlayer ^\n`)).to.include("overlay");
    });

    it("suggests audio channels, defined names, and files", () => {
        const media = ["audio/theme.ogg", "images/x.png"];
        expect(completions("label a:\n    play ^\n")).to.include.members(["music", "sound"]);
        expect(completions("label a:\n    play music ^\n", media)).to.include("theme");
        expect(completions('label a:\n    play music "^\n', media)).to.deep.equal(["audio/theme.ogg"]);
        expect(completions("label a:\n    play music theme ^\n", media)).to.include.members(["fadein", "loop"]);
        expect(completions("label a:\n    play music theme loop ^\n", media)).to.not.include("loop");
    });

    it("suggests symbols and members in Python blocks", () => {
        const code =
            "init python:\n    class Hero:\n        def __init__(self):\n            self.health = 3\n        def heal(self, by):\n            pass\n";
        const items = completions(`${STORY}${code}default hero = Hero()\nlabel a:\n    $ ^\n`);
        expect(items).to.include.members(["points", "hero", "Hero", "renpy", "Character", "len"]);
        expect(completions(`${code}default hero = Hero()\nlabel a:\n    $ hero.^\n`)).to.include.members(["heal", "health"]);
        expect(completions("label a:\n    $ renpy.show_scr^\n")).to.include("show_screen");
        expect(completions("label a:\n    $ renpy.music.^\n")).to.include("play");
        expect(completions("label a:\n    $ persistent.seen = 1\n    if persistent.^\n")).to.include("seen");
        expect(completions("define gui.accent = 1\nlabel a:\n    $ gui.^\n")).to.include("accent");
    });

    it("suggests inherited class members", () => {
        const code =
            "init python:\n    class Unit:\n        def __init__(self):\n            self.hp = 3\n        def heal(self, by):\n            pass\n" +
            "    class Hero(Unit):\n        def cast(self):\n            pass\n        def rest(self):\n            ";
        expect(completions(`${code}self.^\n`)).to.have.members(["__init__", "hp", "heal", "cast", "rest"]);
        expect(completions(`${code}f(self.^\n`)).to.include.members(["hp", "cast"]);
        expect(completions(`${code}super().^\n`)).to.have.members(["__init__", "hp", "heal"]);
        expect(completions(`${code}other = Unit()\n            other.^\n`)).to.have.members(["__init__", "hp", "heal"]);
        expect(completions(`${code}pass\ndefault h = Hero()\nlabel a:\n    $ h.heal(^)\n`)).to.include("by=");
        expect(completions(`${code}pass\n    class Foo:\n        def x(self):\n            unknown.^\n`)).to.not.include("x");
    });

    it("suggests parameter keywords and local variables", () => {
        const code = "init python:\n    def add(amount, *rest, note=None):\n        total = 1\n        return to^\n";
        expect(completions(code)).to.include.members(["amount", "total"]);
        expect(completions("init python:\n    def add(amount, *rest, note=None):\n        pass\nlabel a:\n    $ add(^)\n")).to.include.members([
            "amount=",
            "note=",
        ]);
        expect(completions("screen s(title):\n    text ^\n")).to.include("title");
    });

    it("completes screens by displayable", () => {
        expect(completions("screen s():\n    ^\n")).to.include.members(["vbox", "textbutton", "use", "modal"]);
        const button = completions('screen s():\n    textbutton "x" ^\n');
        expect(button).to.include.members(["action", "xalign"]);
        expect(completions('screen s():\n    textbutton "x" action ^\n')).to.include.members(["Jump", "Return"]);
        expect(completions("screen other():\n    pass\nscreen s():\n    use ^\n")).to.include("other");
        expect(completions("screen s():\n    vbox:\n        ^\n")).to.include.members(["spacing", "text"]);
        expect(completions("screen s():\n    vbox:\n        box_wrap ^\n")).to.include.members(["True", "False"]);
    });

    it("completes ATL and styles", () => {
        const atl = completions("transform t:\n    ^\n");
        expect(atl).to.include.members(["xalign", "linear", "parallel"]);
        expect(completions("transform t:\n    linear 1.0 ^\n")).to.include("alpha");
        expect(completions("label a:\n    show eileen:\n        ^\n")).to.include("zoom");
        expect(completions("style big:\n    pass\nstyle bigger is ^\n")).to.include("big");
        expect(completions("style big:\n    ^\n")).to.include.members(["color", "hover_color"]);
    });

    it("completes names inside strings", () => {
        const names = `${STORY}label a:\n    pass\nscreen menu_screen():\n    pass\n`;
        expect(completions(`${names}label b:\n    "You have [po^"\n`)).to.include("points");
        expect(completions(`${names}label b:\n    "Go {a=jump:^"\n`)).to.include("a");
        expect(completions(`${names}label b:\n    "Some {^"\n`)).to.include.members(["b", "color", "w"]);
        expect(completions(`${names}screen s():\n    textbutton "x" action Jump("^")\n`)).to.include("a");
        expect(completions(`${names}screen s():\n    textbutton "x" action Show("^")\n`)).to.include("menu_screen");
        expect(completions(`${names}screen s():\n    textbutton "x" action SetVariable("^", 1)\n`)).to.include("points");
    });

    it("suppresses completions in dialogue and comments", () => {
        expect(completions(`${STORY}label a:\n    e "Hello th^ere"\n`)).to.deep.equal([]);
        expect(completions(`${STORY}label a:\n    # jump ^\n`)).to.deep.equal([]);
    });

    it("suggests custom statement keywords from docstrings", () => {
        const music = [
            "define tracks.calm = 1",
            "define tracks.battle = 2",
            "python early:",
            "    def parse_track(l):",
            '        """Plays a track.',
            "",
            "        Args:",
            "            track (tracks): What to play.",
            "",
            "        Keyword Args:",
            "            fade (float): Seconds to fade for.",
            "            once (flag): Play it once.",
            '        """',
            "        pass",
            '    renpy.register_statement("track", parse=parse_track)',
            "label a:",
            "    ",
        ].join("\n");
        expect(completions(`${music}^\n`)).to.include("track");
        expect(completions(`${music}track ^\n`)).to.deep.equal(["tracks.battle", "tracks.calm"]);
        expect(completions(`${music}track tracks.calm ^\n`)).to.deep.equal(["fade", "once"]);
        expect(completions(`${music}track tracks.calm once ^\n`)).to.deep.equal(["fade"]);
    });

    it("ignores parse function parameter docstrings and keeps .keyword() completions", () => {
        const custom = [
            "python early:",
            "    def parse_fx(lexer):",
            '        """Plays an effect.',
            "",
            "        Args:",
            "            lexer (Lexer): The Ren'Py lexer.",
            '        """',
            '        if lexer.keyword("fade"):',
            "            pass",
            '        if lexer.keyword("loop"):',
            "            pass",
            '    renpy.register_statement("fx", parse=parse_fx)',
            "label a:",
            "    fx ^\n",
        ].join("\n");
        expect(completions(custom)).to.include.members(["fade", "loop"]).and.not.include("lexer");
    });

    it("suggests scrollbar_unscrollable values", () => {
        expect(completions("screen s():\n    viewport:\n        scrollbar_unscrollable ^\n")).to.include.members(["None", '"insensitive"', '"hide"']);
    });

    it("completes Unicode labels", () => {
        const { project, script, position } = open("label 開始:\n    pass\nlabel a:\n    jump 開^\n");
        const list = complete(project, script, position)!;
        expect(list.items.map(({ label }) => label)).to.include("開始");
        expect(script.document.source.slice(list.start, script.document.offsetAt(position))).to.equal("開");
    });

    it("completes video files in Movie() and respects showAutomaticImages option", () => {
        const files = ["images/hero.png", "videos/intro.webm"];
        expect(completions('image m = Movie(play="^")\n', files)).to.include("videos/intro.webm");

        const { project, script, position } = open("image defined_bg = 'images/hero.png'\nlabel a:\n    show ^\n", files);
        const withAuto = complete(project, script, position, { showAutomaticImages: true })!.items.map(({ label }) => label);
        const withoutAuto = complete(project, script, position, { showAutomaticImages: false })!.items.map(({ label }) => label);
        expect(withAuto).to.include.members(["defined_bg", "hero"]);
        expect(withoutAuto).to.include("defined_bg").and.not.include("hero");
    });

    it("suggests clean literal property values without legacy placeholder filenames or fake identifiers", () => {
        const bg = completions("screen s():\n    button:\n        idle_background ^\n");
        expect(bg).to.include("None");
        expect(bg).to.not.include("idle_button.png");
        expect(completions("screen s():\n    button:\n        pos ^\n")).to.include("(0, 0)").and.not.include("(xpos, ypos)");
        expect(completions("screen s():\n    on ^\n")).to.include.members(['"show"', '"hide"', '"replace"', '"replaced"']);
        expect(completions("transform t:\n    on ^\n")).to.include.members(["show", "hide", "hover"]);
    });

    it("completes channels for the first argument of Play/Queue/Stop and audio files for the second", () => {
        const files = ["audio/theme.ogg"];
        expect(completions('screen s():\n    textbutton "Go" action Play("^")\n', files)).to.include("music").and.not.include("audio/theme.ogg");
        expect(completions('screen s():\n    textbutton "Go" action Play("music", "^")\n', files)).to.include("audio/theme.ogg");
        expect(completions('screen s():\n    textbutton "Go" action Stop("^")\n', files)).to.include("music").and.not.include("audio/theme.ogg");
    });

    it("boosts screen actions on released properties", () => {
        const { project, script, position } = open("screen s():\n    bar:\n        released ^\n");
        const jumpItem = complete(project, script, position)!.items.find(({ label }) => label === "Jump");
        expect(jumpItem?.rank).to.equal(0);
    });

    it("uses Python completion at top level in _ren.py and inside translate python blocks", () => {
        const renPy = '"""renpy\ninit python:\n"""\ndef helper():\n    pass\n^\n';
        const renItems = completions({ "mod_ren.py": renPy });
        expect(renItems).to.include.members(["helper", "renpy"]).and.not.include("label");

        const tlItems = completions("default points = 0\ntranslate french python:\n    ^\n");
        expect(tlItems).to.include.members(["points", "renpy"]).and.not.include("jump");
    });
});
