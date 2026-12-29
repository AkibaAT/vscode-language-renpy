import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
    CodeLens,
    ColorInformation,
    ColorPresentation,
    commands,
    CompletionList,
    ConfigurationTarget,
    Diagnostic,
    DocumentSymbol,
    extensions,
    Hover,
    languages,
    Location,
    MarkdownString,
    Position,
    Range,
    SemanticTokens,
    SignatureHelp,
    TextDocument,
    Uri,
    window,
    workspace,
    WorkspaceEdit,
} from "vscode";

const SCRIPT = [
    "default points = 0",
    "label intro:",
    '    "You have [points]."',
    "    $ points += 1",
    "    jump outro",
    "label outro:",
    "    jump nowhere",
    "",
].join("\n");

async function until<T>(read: () => Thenable<T> | T, accept: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 15000;
    let value = await read();
    while (!accept(value) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        value = await read();
    }
    return value;
}

function lines(locations: Location[]): number[] {
    return locations.map(({ range }) => range.start.line).sort((a, b) => a - b);
}

function labels(list: CompletionList): string[] {
    return list.items.map(({ label }) => (typeof label === "string" ? label : label.label));
}

describe("language server", () => {
    let directory: string;
    let document: TextDocument;

    before(async () => {
        await extensions.all
            .find(({ packageJSON }) => packageJSON.contributes?.languages?.some((entry: { id: string }) => entry.id === "renpy"))
            ?.activate();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "renpy-server-"));
        const file = path.join(directory, "game", "script.rpy");
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, SCRIPT);
        document = await workspace.openTextDocument(Uri.file(file));
        await window.showTextDocument(document);
    });

    after(async () => {
        await commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        fs.rmSync(directory, { recursive: true });
    });

    it("handles go to definition for labels", async () => {
        const find = () => commands.executeCommand<Location[]>("vscode.executeDefinitionProvider", document.uri, new Position(4, 11));
        expect(lines(await until(find, (found) => found.length > 0))).to.deep.equal([5]);
    });

    it("deduplicates references", async () => {
        const found = await commands.executeCommand<Location[]>("vscode.executeReferenceProvider", document.uri, new Position(0, 9));
        expect(lines(found)).to.deep.equal([0, 2, 3]);
    });

    it("renames variables inside dialogue interpolation", async () => {
        const edit = await commands.executeCommand<WorkspaceEdit>("vscode.executeDocumentRenameProvider", document.uri, new Position(3, 7), "score");
        const edits = edit.get(document.uri);
        expect(edits.map(({ range }) => document.getText(range))).to.deep.equal(["points", "points", "points"]);
        expect(edits.every(({ newText }) => newText === "score")).to.equal(true);
    });

    it("returns single results for hover and completion", async () => {
        const hovers = await commands.executeCommand<Hover[]>("vscode.executeHoverProvider", document.uri, new Position(3, 7));
        expect(hovers.map(({ contents }) => (contents[0] as MarkdownString).value).join()).to.include("default points = 0");
        expect(hovers).to.have.length(1);

        const list = await commands.executeCommand<CompletionList>("vscode.executeCompletionItemProvider", document.uri, new Position(4, 9));
        expect(labels(list).filter((label) => label === "outro")).to.have.length(1);

        const engineFile = path.join(directory, "game", "engine-complete.rpy");
        fs.writeFileSync(engineFile, "label c:\n    $ renpy.\n");
        const engineDoc = await workspace.openTextDocument(Uri.file(engineFile));
        const engine = await until(
            () => commands.executeCommand<CompletionList>("vscode.executeCompletionItemProvider", engineDoc.uri, new Position(1, 12), ".", 200),
            (found) => labels(found).length > 0
        );
        expect(labels(engine)).to.include("jump");
    });

    it("resolves cross-file class definitions", async () => {
        const openScript = (name: string, source: string) => {
            const file = path.join(directory, "game", name);
            fs.writeFileSync(file, source);
            return workspace.openTextDocument(Uri.file(file));
        };
        await openScript("classes.rpy", "init python:\n    class Unit:\n        def hit(self): pass\n    class Hero(Unit): pass\n");
        const { uri } = await openScript("hero.rpy", "default hero = Hero()\n$ hero.hit()\n");
        const find = (command: string, character: number) =>
            until(
                () => commands.executeCommand<Location[]>(command, uri, new Position(1, character)),
                ({ length }) => length > 0
            );
        expect(lines(await find("vscode.executeDefinitionProvider", 8))).to.deep.equal([2]);
        expect(lines(await find("vscode.executeTypeDefinitionProvider", 3))).to.deep.equal([3]);
    });

    it("provides outline, semantic tokens, and code lenses", async () => {
        const symbols = await commands.executeCommand<DocumentSymbol[]>("vscode.executeDocumentSymbolProvider", document.uri);
        expect(symbols.map(({ name }) => name)).to.deep.equal(["points", "intro", "outro"]);
        const tokens = await commands.executeCommand<SemanticTokens>("vscode.provideDocumentSemanticTokens", document.uri);
        expect(tokens.data.length).to.be.greaterThanOrEqual(15);
        expect(tokens.data.length % 5).to.equal(0);
        const lenses = await commands.executeCommand<CodeLens[]>("vscode.executeCodeLensProvider", document.uri, 10);
        expect(lenses.map(({ command }) => command?.title)).to.include.members(["1 reference", "$(play) Run from here"]);
        const run = lenses.map(({ command }) => command?.arguments).find((values) => values?.[0] === "intro");
        const line = symbols.find(({ name }) => name === "intro")!.range.start.line + 1;
        expect(run).to.deep.equal(["intro", document.uri.toString(), line]);
    });

    it("handles signature help", async () => {
        const sigFile = path.join(directory, "game", "sig.rpy");
        fs.writeFileSync(sigFile, 'define e = Character("Eileen")\n');
        const sigDoc = await workspace.openTextDocument(Uri.file(sigFile));
        const help = await until(
            () => commands.executeCommand<SignatureHelp | undefined>("vscode.executeSignatureHelpProvider", sigDoc.uri, new Position(0, 21)),
            (value) => (value?.signatures.length ?? 0) > 0
        );
        expect(help?.signatures[0]?.label).to.include("Character(");
    });

    it("provides document colors and presentations via LSP", async () => {
        const colorFile = path.join(directory, "game", "colors.rpy");
        fs.writeFileSync(colorFile, '# skipped "#000"\ndefine accent = "#f00"\n');
        const colorDoc = await workspace.openTextDocument(Uri.file(colorFile));
        const found = await until(
            () => commands.executeCommand<ColorInformation[]>("vscode.executeDocumentColorProvider", colorDoc.uri),
            (list) => list.length > 0
        );
        expect(found).to.have.length(1);
        expect(colorDoc.getText(found[0].range)).to.equal('"#f00"');
        const presentations = await commands.executeCommand<ColorPresentation[]>("vscode.executeColorPresentationProvider", found[0].color, {
            uri: colorDoc.uri,
            range: found[0].range,
        });
        expect(presentations[0]?.label).to.equal('"#ff0000"');
    });

    it("updates diagnostics while typing", async () => {
        const undefinedLabels = () => languages.getDiagnostics(document.uri).filter(({ code }: Diagnostic) => code === "undefined-label");
        expect(await until(undefinedLabels, (found) => found.length === 1)).to.have.length(1);

        const edit = new WorkspaceEdit();
        edit.replace(document.uri, new Range(6, 9, 6, 16), "intro");
        await workspace.applyEdit(edit);
        expect(await until(undefinedLabels, (found) => found.length === 0)).to.have.length(0);
    });

    it("reports broken Python", async () => {
        const file = path.join(directory, "game", "broken.rpy");
        fs.writeFileSync(file, "define broken = f(1 2)\n");
        const broken = await workspace.openTextDocument(Uri.file(file));
        const problems = () => languages.getDiagnostics(broken.uri).map(({ code }) => code);
        expect(await until(problems, (found) => found.length > 0)).to.deep.equal(["python-syntax"]);
    });

    it("checks diagnostics against configured targetVersion", async () => {
        const file = path.join(directory, "game", "gallery.rpy");
        fs.writeFileSync(file, "screen gallery(image):\n    use frame_of(image) as holder\n");
        const gallery = await workspace.openTextDocument(Uri.file(file));
        const releases = () =>
            languages
                .getDiagnostics(gallery.uri)
                .filter(({ code }) => code === "engine-version")
                .map(({ message }) => /needs Ren'Py (\S+)/.exec(message)?.[1]);
        const choose = (version: string | undefined) =>
            workspace.getConfiguration("renpy").update("targetVersion", version, ConfigurationTarget.Global);

        try {
            expect(releases()).to.deep.equal([]);
            await choose("8.2.3");
            expect(await until(releases, (found) => found.length === 2)).to.have.members(["8.3.0", "8.4.0"]);
            await choose("8.3.7");
            expect(await until(releases, (found) => found.length === 1)).to.deep.equal(["8.4.0"]);
            await choose(undefined);
            expect(await until(releases, (found) => found.length === 0)).to.deep.equal([]);
        } finally {
            await choose(undefined);
        }
    });
});
