import { expect } from "chai";
import * as sinon from "sinon";
import { Uri, workspace, WorkspaceFolder } from "vscode";

import { cleanUpPath, getWorkspaceFolder, isRenpyDocument, renpySpawnCwd, stripWorkspaceFromFile } from "src/utilities/vscode-workspace";

describe("vscode-workspace", () => {
    let workspaceStub: sinon.SinonStub;

    beforeEach(() => {
        workspaceStub = sinon.stub(workspace, "workspaceFolders");
    });

    afterEach(() => {
        sinon.restore();
    });

    describe("cleanUpPath", () => {
        it("should remove leading slash from windows drive path", () => {
            expect(cleanUpPath("/C:/projects")).to.equal("C:/projects");
        });

        it("should remove leading slash from windows drive path with different drive", () => {
            expect(cleanUpPath("/D:/workspace")).to.equal("D:/workspace");
        });

        it("should not modify normal unix paths", () => {
            expect(cleanUpPath("/home/user/projects")).to.equal("/home/user/projects");
        });

        it("should not modify relative paths", () => {
            expect(cleanUpPath("../projects")).to.equal("../projects");
        });

        it("should not modify paths without leading slash", () => {
            expect(cleanUpPath("C:/projects")).to.equal("C:/projects");
        });

        it("should handle empty string", () => {
            expect(cleanUpPath("")).to.equal("");
        });
    });

    describe("getWorkspaceFolder", () => {
        it("should return cleaned workspace folder path", () => {
            const mockWorkspaceFolder: WorkspaceFolder = {
                uri: Uri.parse("file:///C:/workspace"),
                name: "workspace",
                index: 0,
            };
            workspaceStub.value([mockWorkspaceFolder]);

            expect(getWorkspaceFolder()).to.equal("C:/workspace");
        });

        it("should return cleaned workspace folder path with leading slash", () => {
            const mockWorkspaceFolder: WorkspaceFolder = {
                uri: Uri.parse("file:///C:/workspace"),
                name: "workspace",
                index: 0,
            };
            // Simulate a path with a leading slash that needs cleanup.
            sinon.stub(mockWorkspaceFolder.uri, "path").value("/C:/workspace");
            workspaceStub.value([mockWorkspaceFolder]);

            expect(getWorkspaceFolder()).to.equal("C:/workspace");
        });

        it("should return empty string when no workspace folders", () => {
            workspaceStub.value(undefined);

            expect(getWorkspaceFolder()).to.equal("");
        });

        it("should return empty string when workspace folders is empty array", () => {
            workspaceStub.value([]);

            expect(getWorkspaceFolder()).to.equal("");
        });

        it("should preserve UNC authority for network workspace folders", () => {
            const uncFolder: WorkspaceFolder = {
                uri: Uri.parse("file://server/share/project"),
                name: "project",
                index: 0,
            };
            workspaceStub.value([uncFolder]);

            expect(getWorkspaceFolder()).to.equal("//server/share/project");
        });
    });

    describe("stripWorkspaceFromFile", () => {
        beforeEach(() => {
            const mockWorkspaceFolder: WorkspaceFolder = {
                uri: Uri.parse("file:///C:/workspace"),
                name: "workspace",
                index: 0,
            };
            sinon.stub(mockWorkspaceFolder.uri, "path").value("C:/workspace");
            workspaceStub.value([mockWorkspaceFolder]);
        });

        it("should strip workspace path from file", () => {
            expect(stripWorkspaceFromFile("C:/workspace/game/script.rpy")).to.equal("game/script.rpy");
        });

        it("should handle case insensitive workspace path", () => {
            expect(stripWorkspaceFromFile("c:/workspace/game/script.rpy")).to.equal("game/script.rpy");
        });

        it("should handle mixed case workspace path", () => {
            expect(stripWorkspaceFromFile("C:/WORKSPACE/game/script.rpy")).to.equal("game/script.rpy");
        });

        it("should handle path not in workspace", () => {
            expect(stripWorkspaceFromFile("C:/other/game/script.rpy")).to.equal("C:/other/game/script.rpy");
        });

        it("should remove leading slashes", () => {
            expect(stripWorkspaceFromFile("/C:/workspace/game/script.rpy")).to.equal("game/script.rpy");
        });

        it("should handle relative paths", () => {
            expect(stripWorkspaceFromFile("game/script.rpy")).to.equal("game/script.rpy");
        });

        it("should not strip sibling directories sharing the workspace prefix", () => {
            expect(stripWorkspaceFromFile("C:/workspace2/game/script.rpy")).to.equal("C:/workspace2/game/script.rpy");
        });

        it("should preserve absolute paths when no workspace folder is open", () => {
            workspaceStub.value([]);
            expect(stripWorkspaceFromFile("/opt/project/game/script.rpy")).to.equal("/opt/project/game/script.rpy");
        });
    });

    describe("renpySpawnCwd", () => {
        it("returns the executable directory when valid and falls back to workspace folder otherwise", () => {
            workspaceStub.value([{ uri: Uri.parse("file:///C:/workspace"), name: "workspace", index: 0 }]);
            expect(renpySpawnCwd("/opt/renpy/renpy.sh")).to.equal("/opt/renpy");
            expect(renpySpawnCwd("renpy.sh")).to.equal("C:/workspace");
        });
    });

    describe("isRenpyDocument", () => {
        it("recognizes renpy scripts and _ren.py modules", () => {
            expect(isRenpyDocument({ languageId: "renpy", fileName: "/game/script.rpy" })).to.equal(true);
            expect(isRenpyDocument({ languageId: "python", fileName: "/game/helpers_ren.py" })).to.equal(true);
            expect(isRenpyDocument({ languageId: "python", fileName: "/game/helpers.py" })).to.equal(false);
        });
    });
});
