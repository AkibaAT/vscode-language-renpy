import { expect } from "chai";

import {
    JumpStatement,
    LabelStatement,
    MenuStatement,
    SayStatement,
    ScreenDisplayable,
    ScreenStatement,
    Statement,
    UserStatement,
} from "src/parser/ast";
import { ScriptDocument } from "src/parser/document";
import { displayablePropertySince } from "src/parser/engine-additions";
import { EngineVersion } from "src/parser/engine-version";
import { conflictingStyle } from "src/parser/grammar";
import { parseLayeredImage } from "src/parser/layered-image";
import { splitCallArguments } from "src/parser/python/tokenizer";
import { StatementRegistry } from "src/parser/statement-registry";

import { stringValue } from "./oracle/canonical";

function parse(source: string, registry = new StatementRegistry(), isPython = false): ScriptDocument {
    return new ScriptDocument(source, registry, isPython);
}

function statements(document: ScriptDocument): Statement[] {
    return document.chunks.flatMap((chunk) => chunk.statements);
}

function issueLines(document: ScriptDocument): string[] {
    return document.issues().map((issue) => `${document.positionAt(issue.start).line + 1}: ${issue.code}`);
}

/** Every issue and node, with offsets into the whole text. */
function snapshot(document: ScriptDocument): string {
    const absolute = (value: unknown, offset: number): unknown => {
        if (Array.isArray(value)) return value.map((entry) => absolute(entry, offset));
        if (!value || typeof value !== "object") return value;
        const entries = Object.entries(value).map(([key, entry]): [string, unknown] =>
            typeof entry === "number" && (key === "start" || key === "end") ? [key, entry + offset] : [key, absolute(entry, offset)]
        );
        return Object.fromEntries(entries);
    };
    const chunks = document.chunks.map((chunk) => [chunk.start, chunk.end, chunk.line, absolute(chunk.statements, chunk.start)]);
    return JSON.stringify([chunks, document.issues()], null, 1);
}

describe("script parser", () => {
    it("records exact identifier spans", () => {
        const source = "label start:\n    jump the_end\n\nlabel the_end:\n    return\n";
        const document = parse(source);
        const [, second] = document.chunks;
        const label = second.statements[0] as LabelStatement;
        const name = label.name!;

        expect(source.slice(second.start + name.start, second.start + name.end)).to.equal("the_end");
        expect(document.positionAt(second.start + name.start)).to.deep.equal({ line: 3, character: 6 });
        expect(document.offsetAt({ line: 3, character: 6 })).to.equal(second.start + name.start);
    });

    it("resolves local labels across outermost statements", () => {
        const document = parse("label start:\n    pass\nlabel .next:\n    jump .next\n");
        const label = statements(document)[1] as LabelStatement;
        expect(label.fullName).to.equal("start.next");
        expect((label.block[0] as JumpStatement).fullName).to.equal("start.next");
    });

    it("parses say statement components", () => {
        const source = 'e happy @ blush "Hi [name]\\n{b}there{/b}" (cps=10) with dissolve id greeting\n';
        const say = statements(parse(source))[0] as SayStatement;
        expect(say.attributes.map((name) => name.text)).to.deep.equal(["happy"]);
        expect(say.temporaryAttributes.map((name) => name.text)).to.deep.equal(["blush"]);
        expect(stringValue(source, say.what)).to.equal("Hi [name]\n{b}there{/b}");
        expect(say.identifier?.text).to.equal("greeting");
    });

    it("distinguishes menu captions, choices, and dialogue", () => {
        const menu = statements(
            parse('menu:\n    e "Which?"\n    "Tea" if thirsty:\n        pass\n    "Nothing":\n        pass\n')
        )[0] as MenuStatement;
        expect(menu.say).to.not.equal(null);
        expect(menu.items.map((item) => item.condition !== null)).to.deep.equal([true, false]);
    });

    it("accepts statements added in Ren'Py 8.6 and 8.7", () => {
        const document = parse("transform t:\n    inherit xalign, yalign\n    alpha 0.5\nscreen s():\n    bar value 1 range 2 action NullAction()\n");
        expect(document.issues()).to.deep.equal([]);
    });

    it("tracks UTF-16 offsets across CRLF, BOM, and surrogate pairs", () => {
        const document = parse('\ufefflabel a:\r\n    "😀" # note\r\n    jump b\r\n');
        const jump = (statements(document)[0] as LabelStatement).block[1] as JumpStatement;
        expect(document.issues()).to.deep.equal([]);
        expect(document.positionAt(jump.target!.start)).to.deep.equal({ line: 2, character: 9 });
    });

    it("reads script sections and trailing Python in _ren.py files", () => {
        const document = parse('import x\n"""renpy\ninit python:\n"""\n\ndef f():\n    pass\n', undefined, true);
        expect(document.issues()).to.deep.equal([]);
        expect(statements(document).map((statement) => statement.kind)).to.deep.equal(["init"]);
    });
});

describe("script parser recovery", () => {
    it("recovers after unknown statements", () => {
        const document = parse("label a:\n    jmp b\n    jump c\n");
        const label = statements(document)[0] as LabelStatement;
        expect(issueLines(document)).to.deep.equal(["2: unknown-statement"]);
        expect(label.block.map((statement) => statement.kind)).to.deep.equal(["error", "jump"]);
    });

    it("recovers label body when colon is missing", () => {
        const document = parse("label a\n    jump b\n");
        expect(issueLines(document)).to.deep.equal(["1: syntax"]);
        expect((statements(document)[0] as LabelStatement).block).to.have.length(1);
    });

    it("terminates unclosed strings at EOL", () => {
        const document = parse('label a:\n    "Hello\n    jump b\n\nlabel b:\n    "It\'s fine."\n');
        expect(issueLines(document)).to.include("2: lexical");
        expect(statements(document).map((statement) => statement.kind)).to.deep.equal(["label", "label"]);
        expect(document.isExact).to.equal(false);
    });

    it("recovers unclosed brackets at the next statement", () => {
        const document = parse("define a = f(1\ndefine b = 2\n\nlabel c:\n    return\n");
        expect(issueLines(document)).to.deep.equal(["1: lexical"]);
        expect(statements(document).map((statement) => statement.kind)).to.deep.equal(["define", "define", "label"]);
    });

    it("reports jump statements missing a target", () => {
        const document = parse("label a:\n    jump \n    return\n");
        expect(issueLines(document)).to.deep.equal(["2: syntax"]);
        expect(((statements(document)[0] as LabelStatement).block[0] as JumpStatement).target).to.equal(null);
    });

    it("reports invalid screen properties without losing siblings", () => {
        const document = parse('screen s():\n    text "a" colr "#fff"\n    textbutton "b" action Return()\n');
        const screen = statements(document)[0] as ScreenStatement;
        expect(issueLines(document)).to.deep.equal(["2: unknown-property"]);
        expect(screen.contents.children.map((child) => (child as ScreenDisplayable).name.text)).to.deep.equal(["text", "textbutton"]);
    });

    it("reports multiline strings in translate blocks", () => {
        const document = parse('translate french strings:\n    old "a\n    b"\n    new "c"\n');
        expect(issueLines(document)[0]).to.equal("2: syntax");
    });
});

describe("statement registry", () => {
    const REGISTRATION = 'python early:\n    renpy.register_statement("chapter title", parse=parse_chapter, block="script")\n';

    it("registers custom statements from script sources", () => {
        const registry = new StatementRegistry();
        const document = parse('chapter title "One":\n    "Hello."\n', registry);
        expect(issueLines(document)).to.deep.equal(["1: syntax"]);

        expect(registry.update("early.rpy", REGISTRATION)).to.equal(true);
        expect(registry.update("early.rpy", `${REGISTRATION}# note\n`)).to.equal(false);
        document.refresh();
        expect(document.issues()).to.deep.equal([]);
        expect((statements(document)[0] as UserStatement).block[0].kind).to.equal("say");

        expect(registry.remove("early.rpy")).to.equal(true);
    });

    it("registers custom screen statements without inventing properties", () => {
        const registry = new StatementRegistry();
        registry.update("early.rpy", 'python early:\n    renpy.register_sl_statement("card", 1, "card_screen").add_positional("title")\n');
        const document = parse('screen s():\n    card "a" anything 5:\n        text "b"\n', registry);
        expect(document.issues()).to.deep.equal([]);
    });
});

describe("script edits", () => {
    const SOURCE = [
        "define e = Character('Eileen')",
        "label start:",
        '    e "Hello" # greeting',
        "    if ready:",
        "        jump .again",
        "    else:",
        "        pass",
        "label .again:",
        "    menu:",
        '        "Yes":',
        "            return",
        "screen s(a, b=1):",
        "    vbox:",
        "        text (a +",
        "            b)",
        "",
    ].join("\n");

    it("incrementally reparses only affected statements", () => {
        const document = parse(SOURCE);
        const [first, , , last] = document.chunks.map((chunk) => chunk.statements);
        const offset = SOURCE.indexOf("Hello");
        document.edit(offset, offset + 5, "Good\\nday");
        expect(document.chunks[0].statements).to.equal(first);
        expect(document.chunks[3].statements).to.equal(last);
        expect(snapshot(document)).to.equal(snapshot(parse(document.source)));
    });

    it("updates local label prefixes after renaming a global label", () => {
        const document = parse(SOURCE);
        const offset = SOURCE.indexOf("start");
        document.edit(offset, offset + 5, "intro");
        expect((statements(document)[2] as LabelStatement).fullName).to.equal("intro.again");
    });

    it("matches a full parse after random edits", () => {
        const pieces = ["\n", "x", "    ", '"', "'", "(", ")", "]", "#", ":", "\\", "\\\n", "label foo:\n", "else:\n", "\t", "\r\n", '"""', "\ufeff"];
        let seed = 42;
        const random = (limit: number) => {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            return Math.floor((seed / 0x80000000) * limit);
        };

        let compared = 0;
        let recovered = 0;
        for (let round = 0; round < 150; round++) {
            const document = parse(SOURCE);
            for (let step = 0; step < 6; step++) {
                const start = random(document.source.length + 1);
                const end = Math.min(document.source.length, start + (random(2) ? random(12) : 0));
                document.edit(start, end, pieces[random(pieces.length)]);
                if (document.isExact) {
                    compared++;
                    expect(snapshot(document)).to.equal(snapshot(parse(document.source)));
                } else {
                    recovered++;
                    document.reparse();
                    const full = parse(document.source);
                    expect(document.isExact).to.equal(full.isExact);
                    expect(snapshot(document)).to.equal(snapshot(full));
                }
            }
        }
        expect(compared).to.be.greaterThan(100);
        expect(recovered).to.be.greaterThan(0);
    });

    it("handles edge cases in ATL, Python, screen, say, _ren.py, and registry parsing", () => {
        expect(issueLines(parse("transform t:\n    linear 1.0 xpos 0\n    badline\n    alpha 0.5\n"))).to.have.length(0);
        expect(issueLines(parse("transform t:\n    warper foo:\n        badline\n"))).to.have.length.greaterThan(0);
        expect(issueLines(parse("transform t:\n    linear 1.0 pos (1, 2) knot (\n        0, 0\n    )\n"))).to.deep.equal([]);
        expect(issueLines(parse("init python in foo hide:\n    x = 1\n"))).to.deep.equal([]);
        expect(issueLines(parse('screen s():\n    text b"a".decode()\n'))).to.deep.equal([]);
        expect(issueLines(parse("screen s():\n    for x in_items:\n        pass\n"))).to.have.length.greaterThan(0);
        expect(issueLines(parse("screen s():\n    text arguments my_args\n"))).to.deep.equal([]);

        const menuDoc = parse('label a:\n    menu:\n        "Choice":\n            pass\n        "Prompt"\n');
        const labelStmt = statements(menuDoc)[0];
        expect(labelStmt.kind).to.equal("label");
        if (labelStmt.kind === "label") {
            const menuStmt = labelStmt.block[0];
            expect(menuStmt.kind).to.equal("menu");
            if (menuStmt.kind === "menu") expect(menuStmt.items.map((item) => item.block !== null)).to.deep.equal([true, false]);
        }
        expect(issueLines(menuDoc)).to.deep.equal([]);

        const renpyInit = parse('"""renpy\ninit offset = 1\n"""\nx = 1\n', new StatementRegistry(), true);
        expect(issueLines(renpyInit)).to.deep.equal([]);
        expect(statements(renpyInit).map((s) => s.kind)).to.deep.equal(["directive", "python"]);

        const renpyEmpty = parse('"""renpy\n"""\nx = 1\n', new StatementRegistry(), true);
        expect(issueLines(renpyEmpty)).to.deep.equal([]);
        expect(statements(renpyEmpty).map((s) => s.kind)).to.deep.equal(["python"]);

        const reg = new StatementRegistry();
        reg.update(
            "a.rpy",
            'python early:\n    # don\'t break\n    renpy.register_statement("ping", block="possible")\n    renpy.register_statement("raw,tag", block="lex")\n'
        );
        expect(reg.statement("ping")?.block).to.equal("possible");
        expect(reg.statement("raw,tag")?.block).to.equal("lex");
    });

    it("recovers incrementally when an edit closes an earlier unclosed delimiter", () => {
        const before = "init python:\n    x = (\nlabel a:\n    pass\n";
        const document = parse(before);
        expect(document.isExact).to.equal(false);
        const insertAt = before.indexOf("\nlabel a:");
        document.edit(insertAt, insertAt, "1)");
        expect(document.isExact).to.equal(true);
        expect(snapshot(document)).to.equal(snapshot(parse(document.source)));
    });

    it("preserves line-1 indentation when parsing layeredimage blocks", () => {
        const source = [
            "layeredimage eileen:",
            "    always:",
            '        "base.png"',
            "    group eyes:",
            '        attribute open default "open.png"',
            "    if a:",
            '        "a.png"',
            "    if b:",
            '        "b.png"',
            "",
        ].join("\n");
        const doc = parse(source);
        const node = statements(doc)[0] as UserStatement;
        const parsed = parseLayeredImage("eileen", source, node.rawBlock!);
        expect([...parsed.groups.keys()]).to.deep.equal(["eyes"]);
        expect(parsed.entries.map((entry) => (entry.kind === "always" ? "always" : entry.name))).to.deep.equal(["always", "open"]);
        expect(parsed.compatibility.nestedIfs).to.deep.equal([]);
    });

    it("detects symmetric style conflicts and state-prefixed displayable versions", () => {
        expect(conflictingStyle("text_align", ["textalign"])).to.equal("textalign");
        expect(conflictingStyle("textalign", ["text_align"])).to.equal("text_align");
        expect(conflictingStyle("text_textalign", ["text_text_align"])).to.equal("text_text_align");
        expect(displayablePropertySince("imagemap", "hover_box_align")).to.equal("8.3.5");
        expect(displayablePropertySince("bar", "hover_thumb_align")).to.equal("8.5.0");
    });

    it("ignores commented register_statement options", () => {
        const reg = new StatementRegistry();
        reg.update(
            "a.rpy",
            'python early:\n    renpy.register_statement(\n        "ping",\n        # block=True,\n        # translatable=True,\n    )\n'
        );
        expect(reg.statement("ping")?.block).to.equal(false);
        expect(reg.statement("ping")?.isTranslatable).to.equal(false);
    });

    it("handles quoted children in register_sl_statement, attribute named when, and 7.x upgradeTo", () => {
        const reg = new StatementRegistry();
        reg.update("a.rpy", 'python early:\n    renpy.register_sl_statement("card", "0")\n    renpy.register_sl_statement("box", "1")\n');
        expect(reg.displayable("card")?.takesChildren).to.equal(false);
        expect(reg.displayable("box")?.takesOneChild).to.equal(true);

        const src = 'layeredimage eileen:\n    attribute when "x.png"\n    group when:\n        attribute ok "y.png"\n';
        const node = statements(parse(src))[0] as UserStatement;
        expect(parseLayeredImage("eileen", src, node.rawBlock!).compatibility.whenClauses).to.deep.equal([]);

        expect(EngineVersion.parse("7.5.3")!.upgradeTo("7.3.0")).to.equal("7.3.0");
        expect(EngineVersion.parse("7.5.3")!.upgradeTo("8.2.0")).to.equal("7.7.0");
    });

    it("parses multiline layeredimage clauses, inline ATL blocks, always properties, and hyphenated attributes", () => {
        const source = [
            "layeredimage eileen:",
            '    always "base.png" pos (10, 20) when show_base',
            "    attribute happy \\",
            '        "happy.png" at transform:',
            "        if flag:",
            "            alpha 0.5",
            '    attribute dark-blue "blue.png" if_all [',
            '        "dark-blue",',
            '        "happy"',
            "    ]",
            '    attribute calm "calm.png" if_all when',
            "",
        ].join("\n");
        const node = statements(parse(source))[0] as UserStatement;
        const parsed = parseLayeredImage("eileen", source, node.rawBlock!);

        const [always, happy, darkBlue, calm] = parsed.entries;
        expect(always).to.deep.equal({ kind: "always", displayable: '"base.png"', x: 10, y: 20 });
        expect(happy.kind === "attribute" && happy.displayable).to.equal('"happy.png"');
        expect(darkBlue.kind === "attribute" && darkBlue.ifAll).to.deep.equal(["dark-blue", "happy"]);
        expect(calm.kind === "attribute" && calm.ifAll).to.deep.equal(["when"]);
        expect(parsed.conditions).to.deep.equal([]);
        expect(parsed.compatibility.atTransforms).to.have.length(1);
        expect(parsed.compatibility.whenClauses).to.have.length(1);
        expect(parsed.compatibility.nestedIfs).to.deep.equal([]);
    });

    it("tracks post-8.0 displayable property versions such as areapicker", () => {
        expect(displayablePropertySince("areapicker", "extra_alt")).to.equal("8.2.0");
        expect(displayablePropertySince("areapicker", "group_alt")).to.equal("8.2.0");
    });

    it("parses properties on custom displayables using copy_properties", () => {
        const reg = new StatementRegistry();
        reg.update(
            "a.rpy",
            [
                "python early:",
                '    renpy.register_sl_displayable("my_btn", MyBtn, "button", 0).copy_properties("button")',
                '    renpy.register_sl_displayable("my_dyn", MyDyn, "default", 0).copy_properties(other)',
                "",
            ].join("\n")
        );
        expect(reg.displayable("my_btn")?.positional).to.equal(0);
        expect(reg.displayable("my_dyn")?.positional).to.equal(null);

        const doc = parse("screen s():\n    my_btn xalign 0.5\n    my_dyn xalign 0.5\n", reg);
        expect(doc.issues()).to.deep.equal([]);
    });

    it("handles UTF-8 BOM in _ren.py and absorbs following else on incremental edits", () => {
        const bomDoc = new ScriptDocument('\ufeff"""renpy\ninit python:\n"""\nx = 1\n', new StatementRegistry(), true);
        expect(bomDoc.issues()).to.deep.equal([]);
        expect(statements(bomDoc)).to.have.length(1);

        const source = "label start:\n    pass\nelse:\n    pass\n";
        const doc = new ScriptDocument(source, new StatementRegistry());
        expect(doc.issues().length).to.be.greaterThan(0);
        const start = source.indexOf("label start:");
        doc.edit(start, start + "label start:".length, "if True:");
        expect(doc.issues()).to.deep.equal([]);
    });

    it("strips inline comments inside multi-line call arguments", () => {
        const expr = 'Composite(\n    (100, # width\n     200),\n    (0, 0), "a.png"\n)';
        const { args } = splitCallArguments(expr, expr.indexOf("("));
        expect(args[0]).to.not.include("# width");
        expect(args).to.have.length(3);
    });
});
