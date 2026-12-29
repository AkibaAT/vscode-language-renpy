import { expect } from "chai";
import { CancellationTokenSource, InlineValueContext, InlineValueVariableLookup, Position, Range, TextDocument, Uri } from "vscode";

import { inlineValueVariables } from "src/features/inline-values";
import { RenpyInlineValuesProvider } from "src/inline-values";

import { open } from "./scripts";

function lookups(text: string): string[] {
    const { project, script } = open(text);
    const lastLine = text.split("\n").length - 1;
    return inlineValueVariables(project, script, 0, lastLine).map((v) => `${v.start.line + 1}:${v.name}`);
}

describe("inline values", () => {
    it("reports variables from statements, python blocks, conditions and dialogue", () => {
        const script = [
            "default points = 0",
            'define greeting = "hi"',
            "label start:",
            '    $ bond.gain(points, "walk")',
            "    if points > 1:",
            '        s "Points: [points!t], {b}bold{/b}"',
            "    python:",
            "        bonus = len(greeting) + points",
            "        # ignored_comment = 1",
        ].join("\n");

        expect(lookups(script)).to.deep.equal([
            "1:points",
            "2:greeting",
            "4:bond",
            "4:points",
            "5:points",
            "6:points",
            "8:bonus",
            "8:greeting",
            "8:points",
        ]);
    });

    it("ignores text tags, mismatched brackets, comments, method names, keywords and speakers", () => {
        const script = [
            "label start:",
            '    s "hello {b}bold{/b} [broken}"',
            "    # score = 10",
            '    $ total = sum([1, 2, 3]) if True else len("abc")',
        ].join("\n");

        expect(lookups(script)).to.deep.equal(["4:total"]);
    });

    it("skips references to defined functions, classes, transforms and characters", () => {
        const script = [
            'define e = Character("Eileen")',
            "init python:",
            "    def helper(x):",
            "        return x + 1",
            "    class Counter:",
            "        pass",
            "transform fade_in:",
            "    alpha 1.0",
            "label start:",
            "    $ speaker = e",
            "    $ value = helper(points)",
            "    $ counter = Counter()",
            "    show eileen at fade_in",
        ].join("\n");

        expect(lookups(script)).to.deep.equal(["3:x", "4:x", "10:speaker", "11:value", "11:points", "12:counter"]);
    });

    it("ignores attribute names accessed on local variables", () => {
        const script = ["init python:", "    def show_hp(hero):", "        return hero.hp + hero.stats.max_hp"].join("\n");
        expect(lookups(script)).to.deep.equal(["2:hero", "3:hero"]);
    });

    it("maps LSP variables into VS Code inline value lookups", async () => {
        const calls: [string, number, number][] = [];
        const provider = new RenpyInlineValuesProvider((uri, firstLine, lastLine) => {
            calls.push([uri, firstLine, lastLine]);
            return Promise.resolve([{ name: "points", start: { line: 3, character: 6 }, end: { line: 3, character: 12 } }]);
        });
        const document = { uri: Uri.file("/game/script.rpy"), lineCount: 10 } as unknown as TextDocument;
        const viewport = new Range(new Position(1, 0), new Position(20, 0));
        const context: InlineValueContext = { frameId: 1, stoppedLocation: new Range(new Position(3, 0), new Position(3, 0)) };
        const source = new CancellationTokenSource();
        try {
            const values = (await provider.provideInlineValues(document, viewport, context, source.token)) as InlineValueVariableLookup[];
            expect(calls).to.deep.equal([[document.uri.toString(), 1, 9]]);
            expect(values).to.have.lengthOf(1);
            expect(values[0].variableName).to.equal("points");
            expect(values[0].range).to.deep.equal(new Range(new Position(3, 6), new Position(3, 12)));
        } finally {
            source.dispose();
        }
    });

    it("returns nothing when the fetcher returns no variables", async () => {
        const provider = new RenpyInlineValuesProvider(() => Promise.resolve([]));
        const document = { uri: Uri.file("/game/script.rpy"), lineCount: 3 } as unknown as TextDocument;
        const context: InlineValueContext = { frameId: 1, stoppedLocation: new Range(new Position(2, 0), new Position(2, 0)) };
        const source = new CancellationTokenSource();
        try {
            const values = await provider.provideInlineValues(document, new Range(new Position(0, 0), new Position(2, 0)), context, source.token);
            expect(values).to.deep.equal([]);
        } finally {
            source.dispose();
        }
    });

    it("returns nothing when the variable fetcher rejects", async () => {
        const provider = new RenpyInlineValuesProvider(() => Promise.reject(new Error("LSP restarting")));
        const document = { uri: Uri.file("/game/script.rpy"), lineCount: 5 } as unknown as TextDocument;
        const context: InlineValueContext = { frameId: 1, stoppedLocation: new Range(new Position(0, 0), new Position(0, 0)) };
        const source = new CancellationTokenSource();
        try {
            const values = await provider.provideInlineValues(document, new Range(new Position(0, 0), new Position(4, 0)), context, source.token);
            expect(values).to.deep.equal([]);
        } finally {
            source.dispose();
        }
    });

    it("returns nothing when there is no stopped location", async () => {
        let called = false;
        const provider = new RenpyInlineValuesProvider(() => {
            called = true;
            return Promise.resolve([]);
        });
        const document = { uri: Uri.file("/game/script.rpy"), lineCount: 5 } as unknown as TextDocument;
        const context = { frameId: 1, stoppedLocation: undefined } as unknown as InlineValueContext;
        const source = new CancellationTokenSource();
        try {
            const values = await provider.provideInlineValues(document, new Range(0, 0, 4, 0), context, source.token);
            expect(values).to.deep.equal([]);
            expect(called).to.equal(false);
        } finally {
            source.dispose();
        }
    });
});
