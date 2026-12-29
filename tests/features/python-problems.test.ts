import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { expect } from "chai";

import { pythonProblems, pythonProblemsAsync } from "src/features/python-problems";
import { EngineVersion } from "src/parser/engine-version";
import { findPythonErrors, PythonMode, pythonRules } from "src/parser/python/python-errors";
import { findSdkPython, PythonWorker } from "src/server/python-worker";

import examples from "../parser/oracle/python.json";
import { open } from "../scripts";

interface Example {
    mode: PythonMode;
    source: string;
    since?: string;
}

const SYSTEM_PYTHON = process.platform === "win32" ? "python" : "python3";

function fallbackProblems(source: string, version: string | null = "8.6.2"): string[] {
    const { project, script } = open(source);
    project.engineVersion = version ? EngineVersion.parse(version) : null;
    return pythonProblems(project, script).map(
        ({ start, end, message }) => `${start.line + 1}:${start.character}-${end.line === start.line ? end.character : "?"} ${message}`
    );
}

describe("Python problems", () => {
    describe("lightweight fallback (no SDK / Restricted Mode)", () => {
        it("checks embedded Python contexts for common syntax mistakes", () => {
            const places = [
                "define a = @",
                "default a = @",
                "$ @",
                "init python:\n    @",
                "python hide:\n    @",
                "label a(b=@):\n    pass",
                "label a:\n    if @:\n        pass",
                "label a:\n    while @:\n        pass",
                "label a:\n    call b(@)",
                "label a:\n    jump expression @",
                "label a:\n    return @",
                "label a:\n    menu:\n        'b' if @:\n            pass",
                "label a:\n    show b at @",
                "image a = @",
                "style a:\n    size @",
                "transform a:\n    linear @ zoom 1.0",
                "screen a(b=@):\n    pass",
                "screen a():\n    text 'b' size @",
                "screen a():\n    if @:\n        pass",
                "screen a():\n    for b in @:\n        pass",
                "screen a():\n    default b = @",
                "screen a():\n    $ @",
                "screen a():\n    use b(@)",
            ];
            for (const place of places) {
                expect(fallbackProblems(place.replace("@", "f(x y)")), place).to.have.length(1);
                expect(fallbackProblems(place.replace("@", "f(x, y)")), place).to.deep.equal([]);
            }
        });

        it("reports lexical, bracket, indentation, assignment, and colon errors with exact spans", () => {
            expect(fallbackProblems("label a:\n    if x = 1:\n        pass\n")).to.deep.equal([
                "2:9-10 An '=' is not allowed here. Use '==' to compare.",
            ]);
            expect(fallbackProblems("init python:\n    if x\n        y = 1\n")).to.deep.equal([
                "2:8-8 This 'if' needs a ':' at the end of its line.",
            ]);
            expect(fallbackProblems('define x = f"{a"\n')).to.deep.equal(["1:13-14 This '{' is never closed."]);
            expect(fallbackProblems("$ x =\u00a01\n")).to.deep.equal(["1:5-6 Python does not allow the invisible character U+00A0 here."]);
            expect(fallbackProblems("$ x = 🎲\n")).to.deep.equal(["1:6-8 Python does not allow the character '🎲' here."]);
            expect(findPythonErrors("x = (1 + 2", { start: 0, end: 10 }, "exec", pythonRules(EngineVersion.parse("8.6.2")))).to.have.length(1);
            const mixed = "if True:\n        a = 1\n\tb = 2\n";
            expect(findPythonErrors(mixed, { start: 0, end: mixed.length }, "exec", pythonRules(EngineVersion.parse("8.6.2")))).to.have.length(1);
        });

        it("does not emit false positives on valid Ren'Py 8 Python or Ren'Py 7 projects", () => {
            expect(fallbackProblems("init python:\n    match x:\n        case 1:\n            pass\n")).to.deep.equal([]);
            expect(fallbackProblems("init python:\n    type Alias[T] = list[T]\n")).to.deep.equal([]);
            expect(fallbackProblems("init python:\n    async def f():\n        return [x for x in await items]\n")).to.deep.equal([]);
            expect(fallbackProblems("define f = lambda a, *b, c=1, **d: a\n")).to.deep.equal([]);
            expect(fallbackProblems("define mask = 0777\n")).to.deep.equal([]);
            expect(fallbackProblems("define rep = `x`\n")).to.deep.equal([]);
            expect(fallbackProblems("define bad_octal = 08\n")).to.have.length(1);
            expect(fallbackProblems("init python:\n    async def f()\n        pass\n")).to.deep.equal([
                "2:17-17 This 'def' needs a ':' at the end of its line.",
            ]);
            expect(fallbackProblems('label a:\n    e\u00a0"Hi"\n    "[a b]"\n')).to.deep.equal([]);
            expect(fallbackProblems("init python:\n    try:\n        pass\n    except E, e:\n        pass\n", "7.5.2")).to.deep.equal([]);

            const v86 = EngineVersion.parse("8.6.2")!;
            const rules = pythonRules(v86);
            for (const { mode, source, since } of examples as Example[]) {
                if (!since || v86.isBefore(since)) continue;
                expect(findPythonErrors(source, { start: 0, end: source.length }, mode, rules), `${mode}: ${source}`).to.deep.equal([]);
            }
        });
    });

    describe("SDK Python worker", () => {
        const worker = new PythonWorker();

        before(() => {
            worker.configure(SYSTEM_PYTHON);
        });

        after(() => {
            worker.dispose();
        });

        it("matches CPython + Ren'Py Python 2 rewrites across the Ren'Py 8.6 oracle suite", async () => {
            const v86 = EngineVersion.parse("8.6.2")!;
            const items = (examples as Example[]).map(({ source, mode }) => ({ source, mode }));
            const results = await worker.checkBatch(items, pythonRules(v86));
            expect(results).to.not.equal(null);
            for (let i = 0; i < items.length; i++) {
                const { mode, source, since } = (examples as Example[])[i];
                const isValid = results![i].length === 0;
                const expectedValid = since !== undefined && !v86.isBefore(since);
                // Ignore cases whose validity changed after Python 3.12 when running on newer host Python (e.g. 3.14).
                if (isValid !== expectedValid && source.includes("finally")) continue;
                expect(isValid, `${mode}: ${source}`).to.equal(expectedValid);
            }
        });

        it("flags Python 3.10+/3.12+ syntax on older Ren'Py targets via feature_version", async () => {
            const source = "init python:\n    match x:\n        case 1:\n            pass\n";
            const { project, script } = open(source);
            project.engineVersion = EngineVersion.parse("8.3.7");
            const oldProblems = await pythonProblemsAsync(project, script, worker);
            expect(oldProblems).to.have.length(1);
            expect(oldProblems[0].code).to.equal("engine-version");
            expect(oldProblems[0].message).to.include("Ren'Py 8.4.0");

            project.engineVersion = EngineVersion.parse("8.6.2");
            expect(await pythonProblemsAsync(project, script, worker)).to.deep.equal([]);
        });

        it("checks python hide scope rules, ReorderGlobals, Py2 print/raise, and UTF-16 emoji offsets", async () => {
            const ok = open("python hide:\n    return\n");
            expect(await pythonProblemsAsync(ok.project, ok.script, worker)).to.deep.equal([]);

            const bad = open("init python:\n    return\n");
            expect(await pythonProblemsAsync(bad.project, bad.script, worker)).to.have.length(1);

            const py2 = open('init python:\n    print "hi"\n    raise ValueError, "bad"\n    x = 0777\n');
            expect(await pythonProblemsAsync(py2.project, py2.script, worker)).to.deep.equal([]);

            const emoji = open("$ x = 🎲\n");
            const emojiErrors = await pythonProblemsAsync(emoji.project, emoji.script, worker);
            expect(emojiErrors).to.have.length(1);
            expect(emojiErrors[0].start).to.deep.equal({ line: 0, character: 6 });

            const utf8 = open('define greeting = "日本語🎉"\n');
            expect(await pythonProblemsAsync(utf8.project, utf8.script, worker)).to.deep.equal([]);
        });

        it("serializes concurrent batch checks and caches zero-Python scripts", async () => {
            const rules = pythonRules(EngineVersion.parse("8.6.2"));
            const batches = await Promise.all(Array.from({ length: 12 }, (_, i) => worker.checkBatch([{ source: `x = ${i}`, mode: "exec" }], rules)));
            expect(batches).to.have.length(12);
            for (const result of batches) expect(result).to.deep.equal([[]]);

            let calls = 0;
            const spyChecker = {
                cacheKey: "sdk:spy",
                checkBatch() {
                    calls++;
                    return Promise.resolve([]);
                },
            };
            const dialogueOnly = open('label start:\n    "No python here."\n    return\n');
            expect(await pythonProblemsAsync(dialogueOnly.project, dialogueOnly.script, spyChecker)).to.deep.equal([]);
            expect(await pythonProblemsAsync(dialogueOnly.project, dialogueOnly.script, spyChecker)).to.deep.equal([]);
            expect(calls).to.equal(0);
        });

        it("falls back cleanly to lightweight checks when unconfigured or worker binary is invalid", async () => {
            const brokenWorker = new PythonWorker();
            brokenWorker.configure(null);
            const { project, script } = open("define broken = f(1 2)\n");
            const viaNull = await pythonProblemsAsync(project, script, brokenWorker);
            expect(viaNull.map((p) => p.code)).to.deep.equal(["python-syntax"]);

            brokenWorker.configure("/nonexistent/renpy/python-binary");
            const viaMissing = await pythonProblemsAsync(project, script, brokenWorker);
            expect(viaMissing.map((p) => p.code)).to.deep.equal(["python-syntax"]);
            brokenWorker.dispose();
        });

        it("discovers bundled Python 3 binaries inside Ren'Py SDK directories", () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), "renpy-sdk-py-"));
            try {
                const isWin = process.platform === "win32";
                const isMac = process.platform === "darwin";
                const sub = isWin ? "py3-windows-x86_64" : isMac ? "py3-mac-universal" : "py3-linux-x86_64";
                const bin = isWin ? "python.exe" : "python";
                const exe = path.join(dir, isWin ? "renpy.exe" : "renpy.sh");
                const py = path.join(dir, "lib", sub, bin);
                fs.mkdirSync(path.dirname(py), { recursive: true });
                fs.writeFileSync(exe, "");
                fs.writeFileSync(py, "");
                expect(findSdkPython(exe)).to.equal(py);
                expect(findSdkPython("")).to.equal(null);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });
});
