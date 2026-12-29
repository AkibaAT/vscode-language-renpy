import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { expect } from "chai";

import { Workspace } from "src/server/workspace";

describe("workspace", () => {
    const dirs: string[] = [];

    function tempDir(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "renpy-ws-"));
        dirs.push(dir);
        return dir;
    }

    afterEach(() => {
        for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    it("does not treat myrenpy/common as an engine root", async () => {
        const root = tempDir();
        const fakeCommon = path.join(root, "myrenpy", "common");
        const realCommon = path.join(root, "renpy", "common");
        fs.mkdirSync(fakeCommon, { recursive: true });
        fs.mkdirSync(realCommon, { recursive: true });
        const fakeScript = path.join(fakeCommon, "script.rpy");
        const realScript = path.join(realCommon, "script.rpy");
        fs.writeFileSync(fakeScript, "label a:\n    pass\n");
        fs.writeFileSync(realScript, "label b:\n    pass\n");

        const ws = new Workspace();
        await ws.addFolder(fakeCommon);
        await ws.addFolder(realCommon);
        expect(ws.projectOf(fakeScript)?.isEngine).to.equal(false);
        expect(ws.projectOf(realScript)?.isEngine).to.equal(true);
    });

    it("handles dotfiles starting with double dots inside a project", async () => {
        const root = tempDir();
        const game = path.join(root, "game");
        fs.mkdirSync(game, { recursive: true });
        const odd = path.join(game, "..foo.rpy");
        fs.writeFileSync(odd, "label start:\n    return\n");

        const ws = new Workspace();
        await ws.addFolder(root);
        expect(ws.projectOf(odd)).to.not.equal(undefined);
        expect(ws.projectOf(odd)?.script(odd)).to.not.equal(undefined);
    });

    it("creates a project for a media-only game directory", async () => {
        const root = tempDir();
        const images = path.join(root, "game", "images");
        fs.mkdirSync(images, { recursive: true });
        const bg = path.join(images, "bg.png");
        fs.writeFileSync(bg, "");

        const ws = new Workspace();
        await ws.addFolder(root);
        expect(ws.projectOf(bg)?.files.get("images/bg.png")).to.equal(bg);
    });

    it("removes standalone scripts outside workspace folders when closed", async () => {
        const dir = tempDir();
        const standalone = path.join(dir, "scratch.rpy");
        fs.writeFileSync(standalone, "label s:\n    return\n");

        const ws = new Workspace();
        ws.openScript(standalone, "label s:\n    return\n");
        expect(ws.projectOf(standalone)).to.not.equal(undefined);
        await ws.closeScript(standalone);
        expect(ws.projectOf(standalone)).to.equal(undefined);
    });

    it("keeps nested game subdirectories in the outermost game root and does not escape workspace", async () => {
        const root = tempDir();
        const outerGame = path.join(root, "game");
        const nestedGame = path.join(outerGame, "scenes", "game");
        fs.mkdirSync(nestedGame, { recursive: true });
        const top = path.join(outerGame, "script.rpy");
        const nested = path.join(nestedGame, "ch1.rpy");
        fs.writeFileSync(top, "label start:\n    jump ch1\n");
        fs.writeFileSync(nested, "label ch1:\n    return\n");

        const ws = new Workspace();
        await ws.addFolder(root);
        expect(ws.projectOf(top)).to.equal(ws.projectOf(nested));

        const parentWithGame = path.join(tempDir(), "game", "my-vn");
        fs.mkdirSync(parentWithGame, { recursive: true });
        const script = path.join(parentWithGame, "script.rpy");
        fs.writeFileSync(script, "label start:\n    return\n");
        const ws2 = new Workspace();
        await ws2.addFolder(parentWithGame);
        expect(ws2.projectOf(script)?.script(script)).to.not.equal(undefined);
        expect(ws2.projectOf(script)?.hasHiddenScripts).to.equal(false);

        const outsideDir = tempDir();
        const standaloneOutside = path.join(outsideDir, "only.rpy");
        fs.writeFileSync(standaloneOutside, "label x:\n    return\n");
        ws2.openScript(standaloneOutside, "label x:\n    return\n");
        expect(ws2.projectOf(standaloneOutside)?.hasHiddenScripts).to.equal(true);
    });

    it("relocates open subfolder scripts when removing a workspace folder and evicts emptied media projects", async () => {
        const root = tempDir();
        const sub = path.join(root, "sub");
        fs.mkdirSync(sub, { recursive: true });
        const script = path.join(sub, "a.rpy");
        fs.writeFileSync(script, "label start:\n    return\n");

        const ws = new Workspace();
        await ws.addFolder(root);
        ws.openScript(script, "label start:\n    return\n");
        ws.removeFolder(root);
        expect(ws.projectOf(script)?.script(script)).to.not.equal(undefined);
        await ws.closeScript(script);
        expect(ws.projectOf(script)).to.equal(undefined);

        const mediaRoot = tempDir();
        const img = path.join(mediaRoot, "game", "images", "bg.png");
        fs.mkdirSync(path.dirname(img), { recursive: true });
        fs.writeFileSync(img, "");
        await ws.addFolder(mediaRoot);
        expect(ws.projectOf(img)).to.not.equal(undefined);
        fs.unlinkSync(img);
        await ws.reload(img);
        expect(ws.projectOf(img)).to.equal(undefined);
    });

    it("skips old-game compiled files and prefers the most specific nested workspace folder", async () => {
        const root = tempDir();
        const script = path.join(root, "script.rpy");
        const archived = path.join(root, "old-game", "stale.rpyc");
        fs.mkdirSync(path.dirname(archived), { recursive: true });
        fs.writeFileSync(script, "label start:\n    return\n");
        fs.writeFileSync(archived, "");

        const ws = new Workspace();
        await ws.addFolder(root);
        expect(ws.projectOf(script)?.hasHiddenScripts).to.equal(false);

        const nested = path.join(root, "subproject");
        const nestedScript = path.join(nested, "script.rpy");
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(nestedScript, "label sub:\n    return\n");
        await ws.addFolder(nested);
        expect(ws.projectOf(nestedScript)).to.not.equal(ws.projectOf(script));
    });

    it("evicts tracked scripts and media when a directory is deleted and detects sibling scripts outside workspace", async () => {
        const root = tempDir();
        const sub = path.join(root, "game", "scenes");
        const ch1 = path.join(sub, "ch1.rpy");
        const img = path.join(sub, "bg.png");
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(ch1, "label ch1:\n    return\n");
        fs.writeFileSync(img, "");

        const ws = new Workspace();
        await ws.addFolder(root);
        expect(ws.projectOf(ch1)?.script(ch1)).to.not.equal(undefined);
        expect(ws.projectOf(img)?.files.size).to.equal(1);

        fs.rmSync(sub, { recursive: true, force: true });
        await ws.reload(sub);
        expect(ws.projectOf(ch1)).to.equal(undefined);

        const extSingle = path.join(tempDir(), "game");
        const only = path.join(extSingle, "script.rpy");
        fs.mkdirSync(extSingle, { recursive: true });
        fs.writeFileSync(only, "label start:\n    return\n");
        ws.openScript(only, "label start:\n    return\n");
        expect(ws.projectOf(only)?.hasHiddenScripts).to.equal(false);

        const extMulti = path.join(tempDir(), "game");
        const first = path.join(extMulti, "a.rpy");
        const second = path.join(extMulti, "b.rpy");
        fs.mkdirSync(extMulti, { recursive: true });
        fs.writeFileSync(first, "label a:\n    return\n");
        fs.writeFileSync(second, "label b:\n    return\n");
        ws.openScript(first, "label a:\n    return\n");
        expect(ws.projectOf(first)?.hasHiddenScripts).to.equal(true);
    });

    it("keeps hasHiddenScripts accurate when a workspace folder is removed while a script stays open", async () => {
        const root = tempDir();
        const game = path.join(root, "game");
        const openFile = path.join(game, "a.rpy");
        const closedFile = path.join(game, "b.rpy");
        fs.mkdirSync(game, { recursive: true });
        fs.writeFileSync(openFile, "label a:\n    jump b\n");
        fs.writeFileSync(closedFile, "label b:\n    return\n");

        const ws = new Workspace();
        await ws.addFolder(root);
        ws.openScript(openFile, "label a:\n    jump b\n");
        ws.removeFolder(root);

        expect(ws.projectOf(openFile)?.hasHiddenScripts).to.equal(true);
    });
});
