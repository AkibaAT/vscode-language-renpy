import { expect } from "chai";

import { RenameError } from "src/analysis/project";

import { Files, open } from "../scripts";

function definition(files: Files | string): string[] {
    const { project, path, position } = open(files);
    return project.definition(path, position).map(({ path: file, start }) => `${file}:${start.line + 1}:${start.character}`);
}

/** The scripts after a rename, or why it was refused. */
function rename(files: Files | string, newName: string): Files | string {
    const { project, path, position } = open(files);
    try {
        const { edits } = project.rename(path, position, newName);
        const result: Files = {};
        for (const file of project.paths) {
            const lines = project.source(file)!.split("\n");
            for (const edit of edits.filter((entry) => entry.path === file).sort((a, b) => b.start.character - a.start.character)) {
                const line = lines[edit.start.line];
                lines[edit.start.line] = line.slice(0, edit.start.character) + edit.text + line.slice(edit.end.character);
            }
            result[file] = lines.join("\n");
        }
        return typeof files === "string" ? result[path] : result;
    } catch (error) {
        if (error instanceof RenameError) return `refused: ${error.message}`;
        throw error;
    }
}

function problems(files: Files | string): string[] {
    const { project } = open(files);
    return project.paths.flatMap((path) => project.problems(path).map(({ start, code }) => `${path}:${start.line + 1} ${code}`));
}

describe("go to definition", () => {
    it("resolves labels including local names and action strings", () => {
        expect(definition({ "a.rpy": "label start:\n    jump e^nd\n", "b.rpy": "label end:\n    return\n" })).to.deep.equal(["b.rpy:1:6"]);
        expect(definition("label a:\n    jump .n^ext\nlabel .next:\n    pass\n")).to.deep.equal(["a.rpy:3:7"]);
        expect(definition('label a:\n    pass\nscreen s():\n    textbutton "x" action Jump("^a")\n')).to.deep.equal(["a.rpy:1:6"]);
        expect(definition('label a:\n    "Go {a=jump:^a}back{/a}."\n')).to.deep.equal(["a.rpy:1:6"]);
    });

    it("resolves variables in dialogue, conditions, and screens", () => {
        const declared = "default points = 0\n";
        for (const use of ['"You have [poi^nts!t] left."', "if poi^nts > 3:\n        pass", "$ poi^nts += 1", '$ f(f"{poi^nts:>3}")']) {
            expect(definition(`${declared}label a:\n    ${use}\n`), use).to.deep.equal(["a.rpy:1:8"]);
        }
        expect(definition(`${declared}screen s():\n    text "[poi^nts]"\n`)).to.deep.equal(["a.rpy:1:8"]);
        expect(definition(`${declared}screen s():\n    timer 1 action SetVariable("poi^nts", 1)\n`)).to.deep.equal(["a.rpy:1:8"]);
    });

    it("resolves say statement speakers", () => {
        expect(definition('define e = Character("Eileen")\nlabel a:\n    ^e happy "Hi"\n')).to.deep.equal(["a.rpy:1:7"]);
    });

    it("prefers enclosing function locals over globals", () => {
        const source = "default x = 1\ninit python:\n    def f(x):\n        return ^x\n    def g():\n        return x\n";
        expect(definition(source)).to.deep.equal(["a.rpy:3:10"]);
        expect(definition(source.replace("^", "").replace("g():\n        return x", "g():\n        return ^x"))).to.deep.equal(["a.rpy:1:8"]);
    });

    it("scopes screen locals per screen", () => {
        const source = 'screen s(x):\n    for i in x:\n        text "[^i]"\nscreen t(x):\n    default i = 2\n    text "[i]"\n';
        expect(definition(source)).to.deep.equal(["a.rpy:2:8"]);
    });

    it("resolves keyword arguments to parameter definitions", () => {
        expect(definition('screen s(title):\n    pass\nlabel a:\n    show screen s(ti^tle="x")\n')).to.deep.equal(["a.rpy:1:9"]);
        expect(definition('screen s(title):\n    pass\nscreen t():\n    timer 1 action Show("s", ti^tle="x")\n')).to.deep.equal(["a.rpy:1:9"]);
    });

    it("resolves names in named stores", () => {
        const store = "init python in inventory:\n    gold = 5\n    def spend():\n        global gold\n        gold -= 1\n";
        expect(definition(`${store}label a:\n    $ inventory.go^ld = 2\n`)).to.deep.equal(["a.rpy:2:4"]);
        expect(definition(`default gold = 0\n${store}label a:\n    $ go^ld = 2\n`)).to.deep.equal(["a.rpy:1:8"]);
    });

    it("falls back to assignments for undeclared names", () => {
        expect(definition("label a:\n    $ mood = 1\n    if mo^od:\n        pass\n")).to.deep.equal(["a.rpy:2:6"]);
        expect(definition("label a:\n    $ persistent.seen = True\n    if persistent.se^en:\n        pass\n")).to.deep.equal(["a.rpy:2:17"]);
    });

    it("matches images by tag and attributes", () => {
        const images = 'image eileen happy red = "a.png"\nimage eileen sad = "b.png"\n';
        expect(definition(`${images}label a:\n    show eil^een red\n`)).to.deep.equal(["a.rpy:1:6"]);
        const { project, path, position } = open("label a:\n    show eil^een sad\n");
        project.addFile("images/eileen sad.png", "images/eileen sad.png");
        expect(project.definition(path, position)[0].path).to.equal("images/eileen sad.png");
    });
});

describe("classes", () => {
    const UNITS = [
        "init python:",
        "    class Weapon(object):",
        "        def __init__(self, title):",
        "            self.title = title",
        "    class Unit(object):",
        "        count = 0",
        "        def __init__(self, name, hp=10):",
        "            self.hp = hp",
        '            self.weapon = Weapon("fist")',
        "        def hit(self, amount):",
        "            self.hp -= amount",
        "            self.last = amount",
        "        @staticmethod",
        "        def make(kind):",
        "            return kind.count",
        "        @classmethod",
        "        def all(cls):",
        "            return cls.count",
        "    class Hero(Unit):",
        "        def __init__(self, name):",
        "            super().__init__(name, hp=20)",
        "            self.mana = 3",
        "        def hit(self, amount):",
        "            super(Hero, self).hit(amount)",
        "",
    ].join("\n");
    /** Lines of the classes that a name leads to. */
    const lines = (use: string) => definition({ "a.rpy": UNITS, "b.rpy": use }).map((place) => place.replace(/^a\.rpy:(\d+):\d+$/, "$1"));
    const inside = (from: string, to: string) => definition(UNITS.replace(from, to)).map((place) => Number(place.split(":")[1]));

    it("resolves object methods and attributes", () => {
        const hero = 'default hero = Hero("x")\n$ ';
        expect(lines(`${hero}hero.hi^t(1)\n`)).to.deep.equal(["23"]);
        expect(lines(`${hero}hero.ma^na = 1\n`)).to.deep.equal(["22"]);
        expect(lines(`${hero}hero.weapon.tit^le = 1\n`)).to.deep.equal(["4"]);
        expect(lines(`${hero}Hero.hi^t(hero, 1)\n`)).to.deep.equal(["23"]);
        expect(lines(`${hero}store.hero.ma^na\n`)).to.deep.equal(["22"]);
        expect(lines(`${hero}hero.unkno^wn\n`)).to.deep.equal([]);
        expect(lines('default hero = Hero("x")\nlabel a:\n    "[hero.ma^na]"\n')).to.deep.equal(["22"]);
    });

    it("resolves members on constructor call expressions", () => {
        expect(lines('$ Hero("x").hi^t(1)\n')).to.deep.equal(["23"]);
        expect(lines('$ store.Hero("x").weapon.tit^le\n')).to.deep.equal(["4"]);
        expect(lines('$ x = [Hero("x").cou^nt]\n')).to.deep.equal(["6"]);
        expect(lines('$ Hero(Unit("x").h^p).hit(1)\n')).to.deep.equal(["8"]);
        expect(lines('$ Hero("x").hit(amo^unt=1)\n')).to.deep.equal(["23"]);
        expect(lines('$ Kind = Hero\n$ Kind("x").ma^na\n')).to.deep.equal(["22"]);
        expect(lines('label a:\n    "[Hero(1).ma^na]"\n')).to.deep.equal(["22"]);
    });

    it("does not infer return types for arbitrary calls", () => {
        const hero = 'default hero = Hero("x")\n$ ';
        expect(lines(`${hero}hero().hi^t(1)\n`)).to.deep.equal([]);
        expect(lines(`${hero}hero.hit(1).hi^t(1)\n`)).to.deep.equal([]);
        expect(lines(`${hero}Hero("x").unkno^wn\n`)).to.deep.equal([]);
        expect(lines("$ unknown().hi^t(1)\n")).to.deep.equal([]);
    });

    it("resolves inherited class members", () => {
        const hero = 'default hero = Hero("x")\n$ ';
        expect(lines(`${hero}hero.h^p\n`)).to.deep.equal(["8"]);
        expect(lines(`${hero}hero.cou^nt\n`)).to.deep.equal(["6"]);
        expect(lines(`${hero}hero.la^st\n`)).to.deep.equal(["12"]);
        expect(lines(`${hero}Hero.al^l()\n`)).to.deep.equal(["17"]);
        expect(inside("super().__init__", "super().__in^it__")).to.deep.equal([7]);
        expect(inside("self).hit(", "self).hi^t(")).to.deep.equal([10]);
    });

    it("resolves self inside class methods", () => {
        expect(inside("self.hp -=", "self.h^p -=")).to.deep.equal([8]);
        expect(inside("cls.count", "cls.cou^nt")).to.deep.equal([6]);
        expect(inside("kind.count", "kind.cou^nt")).to.deep.equal([]);
    });

    it("resolves keyword arguments on method calls", () => {
        const hero = 'default hero = Hero("x")\n$ ';
        expect(lines(`${hero}hero.hit(amo^unt=1)\n`)).to.deep.equal(["23"]);
        expect(lines(`${hero}Unit("x", h^p=1)\n`)).to.deep.equal(["7"]);
        expect(lines("$ unknown.hit(amo^unt=1)\n")).to.deep.equal(["10", "23"]);
        expect(inside("name, hp=20", "name, h^p=20")).to.deep.equal([7]);
    });

    it("propagates types through variable aliases", () => {
        expect(lines('label a:\n    $ x = Hero("x")\n    $ y = x\n    $ y.ma^na\n')).to.deep.equal(["22"]);
        expect(lines('init python:\n    def f():\n        x = Hero("x")\n        x.ma^na\n')).to.deep.equal(["22"]);
        expect(lines("init python:\n    def f(x: Hero, y):\n        x.ma^na\n")).to.deep.equal(["22"]);
        expect(lines('screen s:\n    default x = Hero("x")\n    text x.ma^na\n')).to.deep.equal(["22"]);
        expect(lines("label a:\n    $ x = y\n    $ y = x\n    $ y = Hero(1)\n    $ x.ma^na\n")).to.deep.equal(["22"]);
    });

    it("separates same-named classes across stores", () => {
        const game =
            "init python in game:\n    class Hero:\n        def go(self): pass\n        class Part:\n            def fit(self): pass\n    hero = Hero()\n";
        const find = (use: string) => definition({ "a.rpy": UNITS, "b.rpy": game, "c.rpy": use });
        expect(find("$ game.hero.g^o()\n")).to.deep.equal(["b.rpy:3:12"]);
        expect(find("$ game.hero.ma^na\n")).to.deep.equal([]);
        expect(find("$ game.Hero().g^o()\n")).to.deep.equal(["b.rpy:3:12"]);
        expect(find("$ game.Hero.Part().fi^t()\n")).to.deep.equal(["b.rpy:5:16"]);
        expect(find("init python:\n    from store.game import Hero as G\n    G().g^o()\n")).to.deep.equal(["b.rpy:3:12"]);
        expect(find("$ part = game.Hero.Part()\n$ part.fi^t()\n")).to.deep.equal(["b.rpy:5:16"]);
        expect(find("init python:\n    from store.game import Hero as G\n    g = G()\n    g.g^o()\n")).to.deep.equal(["b.rpy:3:12"]);
    });

    it("finds references to inherited methods", () => {
        const use = 'default unit = Unit("a")\ndefault hero = Hero("b")\n$ unit.h^p\n$ hero.hp\n$ hero.hit(1)\n$ Hero("c").hp\n';
        const { project, path, position } = open({ "a.rpy": UNITS, "b.rpy": use });
        const found = project.references(path, position, true).map((place) => `${place.path}:${place.start.line + 1}`);
        expect(found).to.deep.equal(["a.rpy:8", "a.rpy:11", "b.rpy:3", "b.rpy:4", "b.rpy:6"]);
    });

    it("handles cyclic or unresolved base classes and assignments", () => {
        expect(definition("init python:\n    class A(B): pass\n    class B(A):\n        def x(self): pass\n    a = A()\n    a.^x()\n")).to.deep.equal(
            ["a.rpy:4:12"]
        );
        const chain = Array.from({ length: 5000 }, (_, at) => `$ x${at + 1} = x${at}\n`).join("");
        expect(definition(`${chain}$ x5000.^y\n`)).to.deep.equal([]);
        const web = Array.from({ length: 30 }, (_, at) => `$ self_${at} = C()\n`).join("");
        const many = Array.from(
            { length: 30 },
            (_, at) => `        def m${at}(self):\n            self.n = C()\n            self.n = self.n.n\n`
        ).join("");
        expect(definition(`init python:\n    class C:\n${many}${web}$ self_1.n.n.n.n.n.n.m^3()\n`)).to.deep.equal(["a.rpy:12:12"]);
    });
});

describe("find references", () => {
    it("excludes declarations when includeDeclaration is false", () => {
        const { project, path, position } = open('default ^x = 1\nlabel a:\n    $ x = 2\n    "[x] and x"\n');
        expect(project.references(path, position, true)).to.have.length(3);
        expect(project.references(path, position, false)).to.have.length(2);
    });

    it("finds screen references in actions and config settings", () => {
        const { project, path, position } = open(
            'screen ^s():\n    textbutton "x" action Hide("s")\nlabel a:\n    call screen s\n    $ config.overlay_screens.append("s")\ndefine config.always_shown_screens = ["s"]\n'
        );
        expect(project.references(path, position, false).map(({ start }) => start.line)).to.deep.equal([1, 3, 4, 5]);
    });
});

describe("rename", () => {
    it("renames variables across scripts, dialogue, and screens", () => {
        const source = [
            "default ^hp = 3",
            "screen s():",
            '    text "HP: [hp]" size hp',
            '    textbutton "Heal" action SetVariable("hp", hp + 1)',
            "label a:",
            "    $ store.hp = max(hp, f(hp=1))",
            '    "The word hp stays. [hp!q]"',
            '    if hp < 1 and "hp" in names:',
            "        pass",
            "",
        ].join("\n");
        expect(rename(source, "health")).to.equal(
            [
                "default health = 3",
                "screen s():",
                '    text "HP: [health]" size health',
                '    textbutton "Heal" action SetVariable("health", health + 1)',
                "label a:",
                "    $ store.health = max(health, f(hp=1))",
                '    "The word hp stays. [health!q]"',
                '    if health < 1 and "hp" in names:',
                "        pass",
                "",
            ].join("\n")
        );
    });

    it("does not rename shadowing locals inside functions", () => {
        const source =
            "default ^x = 1\ninit python:\n    def f(x, y=x):\n        return [x for x in y] + [lambda x: x]\n    def g():\n        global x\n        x = 2\n";
        expect(rename(source, "z")).to.equal(
            "default z = 1\ninit python:\n    def f(x, y=z):\n        return [x for x in y] + [lambda x: x]\n    def g():\n        global z\n        z = 2\n"
        );
    });

    it("renames parameters and matching keyword arguments", () => {
        const source = "init python:\n    def f(si^ze=1):\n        return size\nscreen s(size):\n    text f(size=size)\n";
        expect(rename(source, "width")).to.equal(
            "init python:\n    def f(width=1):\n        return width\nscreen s(size):\n    text f(width=size)\n"
        );
    });

    it("renames labels along with local labels and translations", () => {
        const files = {
            "a.rpy": 'label ^intro:\n    "Hi."\n    jump .next\nlabel intro.next:\n    jump intro\n',
            "tl/fr/a.rpy": 'translate french intro_0123abcd:\n    "Salut."\n\ntranslate french intro_next_0123abcd:\n    "Bon."\n',
        };
        expect(rename(files, "opening")).to.deep.equal({
            "a.rpy": 'label opening:\n    "Hi."\n    jump .next\nlabel opening.next:\n    jump opening\n',
            "tl/fr/a.rpy": 'translate french opening_0123abcd:\n    "Salut."\n\ntranslate french opening_next_0123abcd:\n    "Bon."\n',
        });
    });

    it("reports invalidated translation entries on rename", () => {
        const { project, path, position } = open({
            "a.rpy": 'default ^x = 1\nlabel a:\n    "[x] [x]"\n    "Nothing."\n',
            "tl/fr/a.rpy": 'translate french a_0123abcd:\n    "[x]"\n',
        });
        expect(project.rename(path, position, "y").changedDialogue).to.equal(1);
    });

    it("renames symbols imported from the default store", () => {
        const source = "default ^x = 1\ninit python in other:\n    from store import x\n    y = x\n";
        expect(rename(source, "z")).to.equal("default z = 1\ninit python in other:\n    from store import z\n    y = z\n");
    });

    it("renames symbols imported inside functions", () => {
        const source =
            "init python:\n    class ^Tool:\n        pass\ninit python in other:\n    def f():\n        from store import Tool\n        return Tool()\n";
        expect(rename(source, "Kit")).to.equal(source.replace("^", "").replaceAll("Tool", "Kit"));
    });

    it("respects aliased store imports", () => {
        const declared = "init python in other:\n    ^x = 1\ninit python:\n";
        for (const use of [
            "    import store.other as other\n    y = other.x\n",
            "    import store.other as o\n    y = o.x\n",
            "    from store import other as o\n    y = o.x\n",
            "    def f():\n        import store.other as o\n        return o.x\n",
        ]) {
            expect(rename(declared + use, "z"), use).to.equal(declared.replace("^x", "z") + use.replace(/\.x\n/, ".z\n"));
        }
    });

    it("distinguishes original and aliased import names", () => {
        const source = "default x = 1\ninit python in other:\n    from store import x as y\n    z = y\n";
        expect(rename(source.replace("x =", "^x ="), "a")).to.equal(source.replace("x =", "a =").replace("import x", "import a"));
        expect(rename(source.replace("z = y", "z = ^y"), "b")).to.equal(source.replace("as y", "as b").replace("z = y", "z = b"));
    });

    it("rejects renaming attributes while allowing store members", () => {
        const classes = "init python:\n    class Foo:\n        hp = 1\n        def hit(self):\n            self.hp -= 1\n";
        const refused = /^refused: Attributes cannot be renamed/;
        expect(rename(`${classes}default foo = Foo()\nlabel a:\n    $ foo.^hp -= 1\n`, "health")).to.match(refused);
        expect(rename(`${classes}label a:\n    $ Foo.^hp -= 1\n`, "health")).to.match(refused);
        expect(rename("label a(foo):\n    $ foo.^hp -= 1\n", "health")).to.match(refused);
        expect(rename("default foo.bar = Foo()\nlabel a:\n    $ foo.bar.^hp -= 1\n", "health")).to.match(refused);
        expect(rename("default persistent.^seen = 1\n$ persistent.seen = 2\n", "s")).to.equal("default persistent.s = 1\n$ persistent.s = 2\n");
        expect(rename("define foo.^x = 1\n$ foo.x = 2\n", "y")).to.equal("define foo.y = 1\n$ foo.y = 2\n");
    });

    it("rejects unsafe renames", () => {
        expect(rename("default ^x = 1\ndefault y = 2\n", "y")).to.match(/^refused: 'y' is already defined in a\.rpy, line 2/);
        expect(rename("default ^x = 1\n", "if")).to.match(/^refused: 'if' is not a valid name/);
        expect(rename("default ^x = 1\n", "a b")).to.match(/^refused/);
        expect(rename("label ^start:\n    pass\n", "begin")).to.match(/^refused: 'start' is a name that Ren'Py itself uses/);
        expect(rename("define config.na^me = 1\n", "title")).to.match(/^refused/);
        expect(rename("label a:\n    $ ^unknown()\n", "b")).to.match(/^refused: No definition/);
        expect(rename("default ^x = 1\ninit python:\n    def f(y):\n        return x + y\n", "y")).to.match(
            /^refused: 'y' already means something else/
        );
        expect(rename("init python:\n    class A:\n        def go(self, fa^r):\n            pass\n    a.go(far=1)\n", "near")).to.match(/^refused/);
    });
});

describe("problems", () => {
    it("reports problems while typing a lambda", () => {
        for (const line of ["$ x = lambda", "$ x = lambda a", "$ x = lambda a:", "$ f(lambda"]) {
            expect(problems(`${line}\nlabel a:\n    jump b\n`), line).to.contain("a.rpy:3 undefined-label");
        }
    });

    it("reports undefined names", () => {
        expect(problems("label a:\n    jump b\n    show screen c\n    show d\n    call expression name\n")).to.deep.equal([
            "a.rpy:2 undefined-label",
            "a.rpy:3 undefined-screen",
            "a.rpy:4 undefined-image",
        ]);
        expect(problems('screen s():\n    textbutton "x" action Jump("b")\n')).to.deep.equal(["a.rpy:2 undefined-label"]);
    });

    it("allows engine symbols and guarded checks", () => {
        expect(
            problems('label a:\n    scene black\n    if renpy.has_label("b"):\n        hide screen c\n    call _splashscreen_none\n')
        ).to.deep.equal(["a.rpy:5 undefined-label"]);
        expect(problems('init python:\n    renpy.image(name, "x.png")\nlabel a:\n    show x\n')).to.deep.equal([]);
    });

    it("reports labels defined twice, except in compile-time branches", () => {
        expect(problems({ "a.rpy": "label x:\n    pass\n", "b.rpy": "label x:\n    pass\n" })).to.deep.equal([
            "a.rpy:1 duplicate-label",
            "b.rpy:1 duplicate-label",
        ]);
        expect(problems("IF renpy.mobile:\n    label x:\n        pass\nELSE:\n    label x:\n        pass\n")).to.deep.equal([]);
    });

    it("skips name diagnostics in compile-only projects", () => {
        const { project } = open("label a:\n    jump b\n");
        project.hasHiddenScripts = true;
        expect(project.problems("a.rpy")).to.deep.equal([]);
    });

    it("updates diagnostics after edits in other files", () => {
        const { project } = open({ "a.rpy": "label a:\n    jump b\n", "b.rpy": "label b:\n    pass\n" });
        expect(project.problems("a.rpy")).to.deep.equal([]);
        project.change("b.rpy", [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } }, text: "c" }]);
        expect(project.problems("a.rpy")).to.have.length(1);
    });

    it("resolves diamond inheritance with Python C3 MRO", () => {
        const { project } = open({
            "a.rpy": [
                "init python:",
                "    class A:",
                "        x = 1",
                "    class B(A):",
                "        pass",
                "    class C(A):",
                "        x = 2",
                "    class D(B, C):",
                "        pass",
                "    d = D()",
                "    y = d.x",
                "",
            ].join("\n"),
        });
        const defs = project.definition("a.rpy", { line: 10, character: 10 });
        expect(defs.map(({ start }) => start.line)).to.deep.equal([6]);
    });

    it("indexes PEP 695 generics, match annotations, f-string quotes, case calls, del, and init-only config", () => {
        const { project } = open({
            "a.rpy": [
                "init python:",
                "    def wrap[T](v: T) -> T:",
                "        return v",
                "    class Box[T]:",
                "        value = 1",
                "    match: int = 1",
                "    match.attr: int = 2",
                "    s = f'{d[\"a:b\"]} {w}'",
                "    fs = [lambda x: x for x in items]",
                '    has = hasattr(store, "dyn")',
                '    SetVariable("mutated", 1)',
                '    # renpy.image("fake", "fake.png")',
                '    config.window_title = "Init Title"',
                "    match target:",
                "        case captured:",
                "            case(helper)",
                "            del helper",
                "label start:",
                "    python:",
                '        config.window_title = "Runtime Title"',
                "",
            ].join("\n"),
        });
        expect(project.config.whileRunning("window_title", "")).to.deep.equal(['"Init Title"']);
        const keys = [...project.occurrencesIn(project.script("a.rpy")!)].map(({ occurrence }) => `${occurrence.key}:${occurrence.role}`);
        expect(keys).to.include("store:wrap:definition");
        expect(keys).to.include("store:Box:definition");
        expect(keys).to.include("store:match:definition");
        expect(keys).to.include("store:d:reference");
        expect(keys).to.include("store:w:reference");
        expect(keys).to.include("store:items:reference");
        expect(keys).to.include("store:mutated:write");
        expect(keys).to.include("store:case:reference");
        expect(keys).to.include("store:helper:reference");
        expect(keys).to.not.include("store:dyn:write");
        expect(keys).to.not.include("image:fake:definition");
    });

    it("renames named-store captures inside functions", () => {
        const { project } = open({
            "a.rpy": "init python in ns:\n    val = 1\n    def get():\n        return val\n",
        });
        const renamed = project.rename("a.rpy", { line: 1, character: 5 }, "renamed");
        expect(renamed?.edits.map(({ path: file, start, text }) => `${file}:${start.line}:${start.character}:${text}`)).to.deep.equal([
            "a.rpy:1:4:renamed",
            "a.rpy:3:15:renamed",
        ]);
    });

    it("handles method ordering for self fields, case bindings, f-string format specs, and multiline config lists", () => {
        const { project } = open({
            "a.rpy": [
                "init python:",
                "    config.image_directories = [",
                '        "art",',
                '        "cg",',
                "    ]",
                "    class Player:",
                "        def heal(self):",
                "            self.hp = 10",
                "        def __init__(self):",
                "            self.name = 'Alex'",
                "    def check(x, color):",
                '        s = f"{color:#06x}"',
                "        match x:",
                "            case target:",
                "                return target",
                "        return s",
                "",
            ].join("\n"),
        });
        expect(project.mediaDirectories("image")).to.deep.equal(["art/", "cg/"]);
        const occurrences = [...project.occurrencesIn(project.script("a.rpy")!)].map(({ occurrence }) => `${occurrence.key}:${occurrence.role}`);
        expect(occurrences).to.include("member:Player.name:definition");
        expect(occurrences).to.include("member:Player.hp:write");
        expect(occurrences).to.not.include("member:Player.hp:definition");
        expect(occurrences).to.not.include("store:match:reference");
        const targetWrites = [...project.occurrencesIn(project.script("a.rpy")!)].filter(
            ({ occurrence }) =>
                occurrence.role === "write" && project.script("a.rpy")!.document.source.slice(occurrence.start, occurrence.end) === "target"
        );
        expect(targetWrites).to.have.length(1);
    });

    it("handles comprehension outer iterables, PEP 695 vs return annotations, SetField, and commented renpy.image", () => {
        const { project, script } = open({
            "a.rpy": [
                "default xs = [1, 2]",
                "init python:",
                "    # renpy.image(dynamic_name, img)",
                "    class Hero:",
                "        def __init__(self, hp=10):",
                "            self.hp = hp",
                "    Kind = Hero",
                "    def wrap[T](v: T) -> T:",
                "        return v",
                "    def make(Hero) -> Hero:",
                "        return Hero",
                "    out = [xs for xs in xs]",
                "    f = (lambda x: x) or (walrus_var := 1)",
                "    Kind(hp=5)",
                "label start:",
                "    show missing_sprite",
                "    return",
                "",
            ].join("\n"),
        });

        // Commented renpy.image() must not suppress undefined-image diagnostics.
        expect(project.problems(script.path).some((p) => p.code === "undefined-image")).to.equal(true);

        // Outermost comprehension iterable `xs` resolves to `store:xs`, not loop local.
        const outLine = 11;
        const outerIterCol = script.document.source.split("\n")[outLine].lastIndexOf("xs");
        expect(project.definition(script.path, { line: outLine, character: outerIterCol })[0]?.start.line).to.equal(0);

        // PEP 695 `v: T` resolves to type param `T`, while `def make(Hero) -> Hero` resolves return `Hero` to class `Hero`.
        const wrapLine = script.document.source.split("\n")[7];
        const vTypeCol = wrapLine.indexOf("T", wrapLine.indexOf("v:"));
        expect(project.definition(script.path, { line: 7, character: vTypeCol })[0]?.start.line).to.equal(7);
        const makeLine = script.document.source.split("\n")[9];
        const retCol = makeLine.lastIndexOf("Hero");
        expect(project.definition(script.path, { line: 9, character: retCol })[0]?.start.line).to.equal(3);

        // Class alias constructor kwargs (`Kind(hp=5)`) resolve to `Hero.__init__` param `hp`.
        expect(project.definition(script.path, { line: 13, character: 9 })[0]?.start.line).to.equal(4);
    });

    it("distinguishes static keyword renpy.image() calls from dynamic f-string calls", () => {
        const staticKw = open('init python:\n    renpy.image(name="eileen happy", d="e.png")\nlabel start:\n    show missing_sprite\n');
        expect(staticKw.project.problems(staticKw.script.path).some((p) => p.code === "undefined-image")).to.equal(true);

        const dynamicFstr = open('init python:\n    renpy.image(f"bg {room}", "b.png")\nlabel start:\n    show missing_sprite\n');
        expect(dynamicFstr.project.problems(dynamicFstr.script.path).some((p) => p.code === "undefined-image")).to.equal(false);
    });

    it("scopes string interpolation indexing to dialogue, screen text, and UI text calls", () => {
        const source = [
            "default score = 0",
            "init python:",
            '    pattern = "[score]"',
            '    notice = Notify("[score]")',
            "screen hud():",
            '    text "[score]" tooltip "[score]"',
            "label start:",
            '    "Score: [score]"',
            "",
        ].join("\n");
        const { project, script } = open(source);
        const renamed = project.rename(script.path, { line: 0, character: 9 }, "points");
        let updated = source;
        for (const edit of [...renamed.edits].sort((a, b) => script.document.offsetAt(b.start) - script.document.offsetAt(a.start))) {
            updated = updated.slice(0, script.document.offsetAt(edit.start)) + edit.text + updated.slice(script.document.offsetAt(edit.end));
        }
        expect(updated).to.include('pattern = "[score]"');
        expect(updated).to.include('notice = Notify("[points]")');
        expect(updated).to.include('text "[points]" tooltip "[points]"');
        expect(updated).to.include('"Score: [points]"');
    });

    it("rejects renaming an inner local to an outer closure variable referenced in scope", () => {
        const source = ["init python:", "    def outer(x):", "        def inner(y):", "            return x + y", "        return inner", ""].join(
            "\n"
        );
        const { project, script } = open(source);
        expect(() => project.rename(script.path, { line: 2, character: 18 }, "x")).to.throw(/already means something else/);
    });

    it("allows renaming an inner local to an unused outer parameter", () => {
        const source = ["init python:", "    def outer(x):", "        def inner(y):", "            return y", "        return x", ""].join("\n");
        const { project, script } = open(source);
        const result = project.rename(script.path, { line: 2, character: 18 }, "x");
        expect(result.edits).to.have.length(2);
    });

    it("does not treat del in init python as a definition or bind SetField to complex expressions", () => {
        const delCase = open("init python:\n    del helper\n");
        expect(delCase.project.lookup("store:helper")).to.deep.equal([]);

        const fieldCase = open('default arr = []\nscreen s():\n    textbutton "Hit" action SetField(arr[0], "hp", 1)\n');
        const allKeys = fieldCase.script.document.chunks.flatMap((chunk) =>
            fieldCase.project.indexOf(fieldCase.script, chunk).occurrences.map(({ key }) => key)
        );
        expect(allKeys).to.not.include("store:arr.hp");
    });

    it("ignores non-None translate python blocks when computing base config variables", () => {
        const { project } = open(
            ['define config.image_directories = ["images"]', "translate french python:", '    config.image_directories = ["tl_images"]', ""].join(
                "\n"
            )
        );
        expect(project.mediaDirectories("image")).to.deep.equal(["images/"]);
    });
});
