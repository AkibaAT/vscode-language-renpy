import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { supportsDebugServer } from "src/debugger";
import { findBuildVersion, findEngineVersion } from "src/server/engine";

describe("engine detection", () => {
    let directory: string;

    const write = (file: string, text = "") => {
        const target = path.join(directory, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
        return target;
    };
    const find = (root: string, settings: { targetVersion?: string; executable?: string } = {}) =>
        findEngineVersion(path.join(directory, root), { targetVersion: "", executable: "", ...settings })?.toString() ?? null;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "renpy-engine-"));
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true });
    });

    it("detects engine version next to the game directory", () => {
        write("story/renpy/vc_version.py", "branch = 'fix'\nversion = '8.4.1.25072401'\n");
        expect(find("story/game")).to.equal("8.4.1");
        expect(find("story")).to.equal("8.4.1");
        expect(find("story/renpy/common")).to.equal("8.4.1");
    });

    it("detects engine version from enclosing SDK", () => {
        write("sdk/renpy/vc_version.py", "version = '8.3.7.25031702'\n");
        expect(find("sdk/tutorial/game")).to.equal("8.3.7");
    });

    it("distinguishes Ren'Py 7.5 and 8.0 by Python runtime", () => {
        const source = "if PY2:\n    version_tuple = (7, 5, 3, vc_version)\nelse:\n    version_tuple = (8, 0, 3, vc_version)\n";
        write("story/renpy/vc_version.py", "vc_version = 22090809\n");
        write("story/renpy/__init__.py", source);
        write("story/lib/py2-linux-x86_64/python");
        expect(find("story/game")).to.equal("7.5.3");
        write("story/lib/py3-linux-x86_64/python");
        expect(find("story/game")).to.equal("8.0.3");
    });

    it("detects debug server support in an SDK", () => {
        write("stock/renpy/arguments.py", 'self.add_argument("--warp", dest="warp")\n');
        write("okapy/renpy/arguments.py", 'self.add_argument(\n    "--debug-server",\n    dest="debug_server",\n)\n');
        expect(supportsDebugServer(path.join(directory, "stock/renpy.sh"))).to.equal(false);
        expect(supportsDebugServer(path.join(directory, "okapy/renpy.sh"))).to.equal(true);
        expect(supportsDebugServer(path.join(directory, "missing/renpy.sh"))).to.equal(false);
        expect(supportsDebugServer("")).to.equal(false);
    });

    it("reads build version from distributed game metadata", () => {
        expect(findBuildVersion(path.join(directory, "story/game"))).to.equal(null);
        write("story/game/script_version.txt", "(8, 5, 2)");
        expect(findBuildVersion(path.join(directory, "story/game"))?.toString()).to.equal("8.5.2");
    });

    it("applies version precedence: setting, local engine, launcher", () => {
        const executable = write("sdk/renpy.sh");
        write("sdk/renpy/vc_version.py", "version = '8.5.3.26051504'\n");
        expect(find("story/game")).to.equal(null);
        expect(find("story/game", { executable })).to.equal("8.5.3");
        write("story/renpy/vc_version.py", "version = '8.2.3.24061702'\n");
        expect(find("story/game", { executable })).to.equal("8.2.3");
        expect(find("story/game", { executable, targetVersion: "7.6" })).to.equal("7.6.0");
    });

    it("falls back to renpy/versions.py and resolves symlinked executables", () => {
        const realExe = write("checkout/renpy.sh");
        write("checkout/renpy/versions.py", 'Version("main", (8, 7, 0), "TBD")\nVersion("fix", (8, 6, 3), "Real Artists Ship")\n');
        const linkExe = path.join(directory, "bin", "renpy");
        fs.mkdirSync(path.dirname(linkExe), { recursive: true });
        fs.symlinkSync(realExe, linkExe);
        expect(find("story/game", { executable: linkExe })).to.equal("8.7.0");

        write("checkout/.git/HEAD", "ref: refs/heads/fix\n");
        expect(find("story/game", { executable: linkExe })).to.equal("8.6.3");
        write("checkout/.git/HEAD", "ref: refs/heads/okapy/8.6.3\n");
        expect(find("story/game", { executable: linkExe })).to.equal("8.6.3");

        const wtExe = write("worktree/renpy.sh");
        write("worktree/renpy/versions.py", 'Version("main", (8, 7, 0), "TBD")\nVersion("fix", (8, 6, 3), "Real Artists Ship")\n');
        write("git-common/worktrees/wt/HEAD", "ref: refs/heads/fix\n");
        write("worktree/.git", "gitdir: ../git-common/worktrees/wt\n");
        expect(find("story/game", { executable: wtExe })).to.equal("8.6.3");
    });

    it("detects SDK version and debug server from macOS .app bundle executables", () => {
        const appExe = write("sdk/renpy.app/Contents/MacOS/renpy");
        write("sdk/renpy/vc_version.py", "version = '8.6.3.26122801'\n");
        write("sdk/renpy/arguments.py", 'debug.add_argument("--debug-server")\n');
        expect(find("story/game", { executable: appExe })).to.equal("8.6.3");
        expect(supportsDebugServer(appExe)).to.equal(true);
    });
});
