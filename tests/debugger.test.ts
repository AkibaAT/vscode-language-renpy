import { DebugProtocol } from "@vscode/debugprotocol";
import { expect } from "chai";
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { DebugConfiguration, DebugSession, workspace } from "vscode";

import { Configuration } from "src/configuration";
import { isDebuggable, RenpyAdapterDescriptorFactory, RenpyConfigurationProvider, RunSession } from "src/debugger";

describe("debugging", () => {
    let sdk: string;

    const useSdk = (option: string) => {
        fs.mkdirSync(path.join(sdk, "renpy"));
        fs.writeFileSync(path.join(sdk, "renpy/arguments.py"), `self.add_argument("${option}")\n`);
        sinon.stub(Configuration, "getRenpyExecutablePath").returns(path.join(sdk, "renpy.sh"));
    };
    const resolve = (config: Partial<DebugConfiguration>) =>
        new RenpyConfigurationProvider().resolveDebugConfiguration(undefined, { type: "renpy", request: "launch", name: "Run", ...config });

    beforeEach(() => {
        sdk = fs.mkdtempSync(path.join(os.tmpdir(), "renpy-sdk-"));
    });

    afterEach(() => {
        sinon.restore();
        fs.rmSync(sdk, { recursive: true });
    });

    it("launches with debugServer when supported by SDK", () => {
        useSdk("--debug-server");
        expect(resolve({})).to.include({ debugServer: true, debugPort: 5678 });
        expect(resolve({ debugServer: false })).to.include({ debugServer: false });
        expect(resolve({ command: "lint" })).to.include({ command: "lint", debugServer: false });
        expect(new RenpyConfigurationProvider().provideDebugConfigurations().map(({ request }) => request)).to.deep.equal(["launch", "attach"]);
    });

    it("falls back to RunSession when SDK lacks debug server", () => {
        useSdk("--warp");
        expect(resolve({})).to.include({ debugServer: false });
        expect(resolve({ debugServer: true })).to.include({ debugServer: false });
        expect(new RenpyConfigurationProvider().provideDebugConfigurations().map(({ request }) => request)).to.deep.equal(["launch"]);
    });

    it("reports isDebuggable only for debug server sessions", () => {
        const session = (type: string, configuration: object) => ({ type, configuration }) as DebugSession;
        expect(isDebuggable(session("renpy", { request: "launch", debugServer: true }))).to.equal(true);
        expect(isDebuggable(session("renpy", { request: "launch", debugServer: false }))).to.equal(false);
        expect(isDebuggable(session("renpy", { request: "attach" }))).to.equal(true);
        expect(isDebuggable(session("python", { request: "attach" }))).to.equal(false);
        expect(isDebuggable(undefined)).to.equal(false);
    });

    it("refuses attach requests in untrusted workspaces", async () => {
        sinon.stub(workspace, "isTrusted").value(false);
        const factory = new RenpyAdapterDescriptorFactory();
        const descriptor = await factory.createDebugAdapterDescriptor({
            type: "renpy",
            request: "attach",
            name: "Attach",
            configuration: { type: "renpy", request: "attach", name: "Attach", host: "127.0.0.1", port: 5678 },
        } as unknown as DebugSession);
        expect(descriptor).to.equal(undefined);
        factory.dispose();
    });

    describe("RunSession", () => {
        let activeRun: RunSession | undefined;

        afterEach(() => {
            activeRun?.handleMessage({
                type: "request",
                seq: 99,
                command: "disconnect",
                arguments: { terminateDebuggee: true },
            } as DebugProtocol.Request);
            activeRun = undefined;
        });

        const start = (code: string) => {
            const messages: DebugProtocol.ProtocolMessage[] = [];
            const run = new RunSession(() => cp.spawn(process.execPath, ["-e", code], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }));
            activeRun = run;
            run.onDidSendMessage((message) => messages.push(message as DebugProtocol.ProtocolMessage));
            const request = (seq: number, command: string, values: object = {}) =>
                run.handleMessage({ type: "request", seq, command, arguments: values } as DebugProtocol.Request);
            const event = async (name: string) => {
                const deadline = Date.now() + 5000;
                while (Date.now() < deadline) {
                    const found = (messages as DebugProtocol.Event[]).find((message) => message.type === "event" && message.event === name);
                    if (found) return found;
                    await new Promise((done) => setTimeout(done, 10));
                }
                throw new Error(`Timed out waiting for DAP event "${name}".`);
            };
            request(1, "initialize", { adapterID: "renpy" });
            request(2, "launch");
            return { request, event };
        };

        it("forwards output and terminates when process exits", async () => {
            const { event } = start("console.log('hello'); process.exitCode = 3");
            expect((await event("output")).body).to.include({ category: "stdout", output: "hello\n" });
            expect((await event("exited")).body).to.deep.equal({ exitCode: 3 });
            await event("terminated");
        });

        it("kills the process on disconnect", async () => {
            const { request, event } = start("console.log('ready'); setInterval(() => {}, 1000)");
            expect((await event("output")).body).to.include({ category: "stdout", output: "ready\n" });
            request(3, "disconnect", { terminateDebuggee: true });
            expect((await event("terminated")).event).to.equal("terminated");
        });
    });
});
