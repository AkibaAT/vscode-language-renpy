import { expect } from "chai";
import * as sinon from "sinon";
import { CustomExecution, ProcessExecution, Task, TaskRevealKind, Uri } from "vscode";

import { Configuration } from "src/configuration";
import { RenpyTaskProvider } from "src/task-provider";

describe("RenpyTaskProvider", () => {
    afterEach(() => {
        sinon.restore();
    });

    it("should provide tasks that report the problem when no executable is configured", () => {
        sinon.stub(Configuration, "getRenpyExecutablePath").returns("");

        const tasks = new RenpyTaskProvider().provideTasks();

        expect(tasks.map((t) => t.name)).to.deep.equal(["compile", "dialogue", "lint", "rmpersistent"]);
        for (const task of tasks) {
            expect(task.execution).to.be.instanceOf(CustomExecution);
        }
    });

    it("should provide process tasks that use the current executable setting", () => {
        const stub = sinon.stub(Configuration, "getRenpyExecutablePath").returns("/opt/renpy/renpy.sh");
        const provider = new RenpyTaskProvider();

        const first = provider.provideTasks()[0].execution as ProcessExecution;
        expect(first).to.be.instanceOf(ProcessExecution);
        expect(first.process).to.equal("/opt/renpy/renpy.sh");
        expect(first.args).to.include("compile");

        stub.returns("/other/renpy.sh");
        const second = provider.provideTasks()[0].execution as ProcessExecution;
        expect(second.process).to.equal("/other/renpy.sh");
    });

    it("preserves user task metadata and workspace folder scope in resolveTask", () => {
        sinon.stub(Configuration, "getRenpyExecutablePath").returns("/opt/renpy/renpy.sh");
        const folder = { uri: Uri.file("/projects/game-b"), name: "game-b", index: 1 };
        const original = new Task({ type: "renpy", command: "lint", args: ["out.txt"] }, folder, "Custom Lint", "renpy");
        original.problemMatchers = ["$renpy"];
        original.presentationOptions = { reveal: TaskRevealKind.Silent };

        const resolved = new RenpyTaskProvider().resolveTask(original)!;
        expect(resolved.name).to.equal("Custom Lint");
        expect(resolved.scope).to.equal(folder);
        expect(resolved.problemMatchers).to.deep.equal(["$renpy"]);
        expect(resolved.presentationOptions).to.deep.equal({ reveal: TaskRevealKind.Silent });
        const execution = resolved.execution as ProcessExecution;
        expect(execution.args).to.deep.equal([folder.uri.fsPath, "lint", "out.txt"]);
    });
});
