import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { commands, DebugSession, Position, Selection, TextEditor, window, workspace } from "vscode";

import { CursorFollower, FOLLOW_REQUEST } from "src/follow-cursor";

describe("following the cursor", () => {
    let folder: string;
    let file: string;
    let editor: TextEditor;
    let follower: CursorFollower;
    let lines: number[];
    let answer: () => Promise<void>;
    let running: boolean;

    const session = {
        type: "renpy",
        configuration: { request: "attach" },
        customRequest: async (command: string, position: { file: string; line: number }) => {
            if (command === "getSceneState") {
                return { currentFile: file, currentLine: 3 };
            }
            expect(command).to.equal(FOLLOW_REQUEST);
            expect(position.file).to.equal(file);
            lines.push(position.line);
            await answer();
            return undefined;
        },
    } as unknown as DebugSession;

    const settle = () => new Promise((done) => setTimeout(done, 150));
    const move = async (line: number, character = 0) => {
        const position = new Position(line - 1, character);
        editor.selection = new Selection(position, position);
        await settle();
    };

    beforeEach(async () => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "renpy-follow-"));
        file = path.join(folder, "script.rpy");
        fs.writeFileSync(file, 'label start:\n    "One."\n    "Two."\n    "Three."\n');
        lines = [];
        answer = async () => {};
        running = true;
        editor = await window.showTextDocument(await workspace.openTextDocument(file));
        follower = new CursorFollower(() => (running ? session : undefined));
        await settle();
    });

    afterEach(async () => {
        follower.dispose();
        await commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        fs.rmSync(folder, { recursive: true });
    });

    it("starts disabled until toggled", async () => {
        await move(2);
        expect(lines).to.deep.equal([]);
        expect(follower.statusText).to.contain("$(eye-closed)");

        follower.toggle();
        await settle();
        await move(3);
        expect(lines).to.deep.equal([2, 3]);
        expect(follower.statusText).to.contain("$(eye)");

        follower.toggle();
        await move(4);
        expect(lines).to.deep.equal([2, 3]);
    });

    it("deduplicates repeated cursor updates on the same line", async () => {
        follower.toggle();
        await move(2);
        await move(2, 6);
        expect(lines).to.deep.equal([1, 2]);
    });

    it("coalesces intermediate cursor moves while request is in flight", async () => {
        let finish = () => {};
        answer = () => new Promise((done) => (finish = done));
        follower.toggle();
        await move(2);
        await move(3);
        await move(4);
        expect(lines).to.deep.equal([1]);

        answer = async () => {};
        finish();
        await settle();
        expect(lines).to.deep.equal([1, 4]);
    });

    it("defers followLine until modified document is saved", async () => {
        follower.toggle();
        await move(2);
        await editor.edit((edit) => edit.insert(new Position(1, 0), '    "Zero."\n'));
        await move(4);
        expect(lines).to.deep.equal([1, 2]);

        await editor.document.save();
        await settle();
        expect(lines).to.deep.equal([1, 2, 4]);
    });

    it("resends followLine after file changes on disk", async () => {
        follower.toggle();
        await move(2);
        fs.writeFileSync(file, 'label start:\n    "One."\n    "Two."\n    "Drei."\n');
        const deadline = Date.now() + 5000;
        while (lines.length < 3 && Date.now() < deadline) await settle();
        expect(editor.document.lineAt(3).text).to.contain("Drei.");
        expect(lines).to.deep.equal([1, 2, 2]);
    });

    it("surfaces followLine error messages", async () => {
        answer = () => Promise.reject(new Error("The game is stopped"));
        follower.toggle();
        await settle();
        expect(follower.statusText).to.contain("$(warning)");

        answer = async () => {};
        await move(2);
        expect(follower.statusText).to.contain("$(eye)");
    });

    it("ignores cursor moves without an active debug session", async () => {
        running = false;
        follower.toggle();
        await move(2);
        expect(lines).to.deep.equal([]);
    });

    it("follows the game without sending cursor moves back", async () => {
        follower.toggleGame();
        await settle();
        expect(follower.followMode).to.equal("game");
        expect(follower.statusText).to.contain("$(compass)");
        expect(window.activeTextEditor?.selection.active.line).to.equal(2);
        expect(lines).to.deep.equal([]);

        await move(1);
        expect(lines).to.deep.equal([]);

        await follower.handleGameLocation({ file, line: 4 });
        expect(window.activeTextEditor?.selection.active.line).to.equal(3);

        follower.toggle();
        expect(follower.followMode).to.equal("cursor");
        expect(follower.statusText).to.contain("$(eye)");
    });

    it("sends previewVariables with followLine requests", async () => {
        const sent: Record<string, unknown>[] = [];
        const capturing = {
            type: "renpy",
            configuration: { request: "attach" },
            customRequest: (command: string, payload: Record<string, unknown>) => {
                if (command === FOLLOW_REQUEST) sent.push(payload);
                return Promise.resolve(undefined);
            },
        } as unknown as DebugSession;
        const previewFollower = new CursorFollower(() => capturing);
        const config = workspace.getConfiguration("renpy.debug");
        const previous = config.get("previewVariables");
        try {
            await config.update("previewVariables", { route: "Mike" }, true);
            previewFollower.toggle();
            await settle();
            expect(sent[0]).to.deep.equal({ file, line: 1, variables: { route: "Mike" } });
        } finally {
            await config.update("previewVariables", previous, true);
            previewFollower.dispose();
        }
    });

    it("ignores stale game location updates after disposal", async () => {
        const tempFollower = new CursorFollower(() => session);
        tempFollower.toggleGame();
        tempFollower.dispose();
        await move(1);
        await tempFollower.handleGameLocation({ file, line: 2 });
        expect(tempFollower.followMode).to.equal("off");
        expect(window.activeTextEditor?.selection.active.line).to.equal(0);
    });

    it("ignores game locations pointing outside the workspace and open editors", async () => {
        const outside = path.join(os.tmpdir(), "renpy-outside-unopened.rpy");
        follower.toggleGame();
        await settle();
        expect(window.activeTextEditor?.document.uri.fsPath).to.equal(file);

        await follower.handleGameLocation({ file: outside, line: 1 });
        expect(window.activeTextEditor?.document.uri.fsPath).to.equal(file);
    });

    it("retries followLine after a transient script reload error without sticking in warning state", async () => {
        let attempts = 0;
        answer = () => {
            attempts++;
            return attempts === 1 ? Promise.reject(new Error("The game reloaded.")) : Promise.resolve();
        };
        follower.toggle();
        await settle();
        expect(follower.statusText).to.contain("$(eye)");

        const deadline = Date.now() + 2000;
        while (attempts < 2 && Date.now() < deadline) await settle();
        expect(attempts).to.equal(2);
        expect(lines).to.deep.equal([1, 1]);
        expect(follower.statusText).to.contain("$(eye)");
    });
});
