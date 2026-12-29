import { createHash } from "node:crypto";

import { expect } from "chai";

import { compareSemver, isAllowedDownloadUrl, isNewerVersion, parseLatestRelease, parseSemver, verifyVsixBytes } from "src/updater";

describe("extension self-updater", () => {
    it("parses and compares semantic versions", () => {
        expect(parseSemver("v1.2.3")).to.deep.equal({ major: 1, minor: 2, patch: 3, prerelease: [] });
        expect(parseSemver("1.2.3-beta.1")).to.deep.equal({ major: 1, minor: 2, patch: 3, prerelease: ["beta", "1"] });
        expect(parseSemver("1.2")).to.equal(null);
        expect(parseSemver("v1.2.3-")).to.equal(null);
        expect(parseSemver("v1.2.3-beta..1")).to.equal(null);

        expect(compareSemver(parseSemver("1.0.1")!, parseSemver("1.0.0")!)).to.be.greaterThan(0);
        expect(compareSemver(parseSemver("1.0.0")!, parseSemver("1.0.0-beta.1")!)).to.be.greaterThan(0);
        expect(compareSemver(parseSemver("1.0.0-beta.2")!, parseSemver("1.0.0-beta.10")!)).to.be.lessThan(0);

        expect(isNewerVersion("v1.0.1", "1.0.0")).to.equal(true);
        expect(isNewerVersion("v1.1.0", "1.0.9")).to.equal(true);
        expect(isNewerVersion("v2.0.0", "1.9.9")).to.equal(true);
        expect(isNewerVersion("v1.0.0", "1.0.0")).to.equal(false);
        expect(isNewerVersion("v0.9.9", "1.0.0")).to.equal(false);
        expect(isNewerVersion("1.0.0", "1.0.0-beta.1")).to.equal(true);
        expect(isNewerVersion("not-a-version", "1.0.0")).to.equal(false);
    });

    /* eslint-disable camelcase */
    it("validates GitHub release payloads and rejects drafts, prereleases, and untrusted URLs", () => {
        const digest = "a".repeat(64);
        const valid = parseLatestRelease({
            tag_name: "v1.0.1",
            html_url: "https://github.com/AkibaAT/vscode-language-renpy/releases/tag/v1.0.1",
            draft: false,
            prerelease: false,
            assets: [
                {
                    name: "other.zip",
                    browser_download_url: "https://github.com/AkibaAT/vscode-language-renpy/releases/download/v1.0.1/other.zip",
                },
                {
                    name: "language-renpy-okapy.vsix",
                    browser_download_url: "https://github.com/AkibaAT/vscode-language-renpy/releases/download/v1.0.1/language-renpy-okapy.vsix",
                    digest: `sha256:${digest.toUpperCase()}`,
                    size: 520_000,
                },
            ],
        });
        expect(valid).to.deep.equal({
            tagName: "v1.0.1",
            version: "1.0.1",
            downloadUrl: "https://github.com/AkibaAT/vscode-language-renpy/releases/download/v1.0.1/language-renpy-okapy.vsix",
            releaseUrl: "https://github.com/AkibaAT/vscode-language-renpy/releases/tag/v1.0.1",
            sha256: digest,
            size: 520_000,
        });

        expect(
            parseLatestRelease({
                tag_name: "v1.0.2",
                draft: true,
                prerelease: false,
                assets: [
                    {
                        name: "language-renpy-okapy.vsix",
                        browser_download_url: "https://github.com/AkibaAT/vscode-language-renpy/releases/download/v1.0.2/language-renpy-okapy.vsix",
                    },
                ],
            })
        ).to.equal(null);

        expect(
            parseLatestRelease({
                tag_name: "v1.0.2-beta.1",
                draft: false,
                prerelease: true,
                assets: [
                    {
                        name: "language-renpy-okapy.vsix",
                        browser_download_url:
                            "https://github.com/AkibaAT/vscode-language-renpy/releases/download/v1.0.2-beta.1/language-renpy-okapy.vsix",
                    },
                ],
            })
        ).to.equal(null);

        expect(
            parseLatestRelease({
                tag_name: "v1.0.2",
                draft: false,
                prerelease: false,
                assets: [
                    {
                        name: "language-renpy-okapy.vsix",
                        browser_download_url: "https://evil.example.com/language-renpy-okapy.vsix",
                    },
                ],
            })
        ).to.equal(null);

        expect(isAllowedDownloadUrl("https://github.com/AkibaAT/vscode-language-renpy/releases/download/v1.0.0/language-renpy-okapy.vsix")).to.equal(
            true
        );
        expect(isAllowedDownloadUrl("https://objects.githubusercontent.com/github-production-release-asset-2e65be/file")).to.equal(true);
        expect(isAllowedDownloadUrl("http://github.com/AkibaAT/vscode-language-renpy/releases/download/v1.0.0/language-renpy-okapy.vsix")).to.equal(
            false
        );
        expect(isAllowedDownloadUrl("https://notgithub.com/file.vsix")).to.equal(false);
        expect(isAllowedDownloadUrl("https://evil-githubusercontent.com/file.vsix")).to.equal(false);
    });
    /* eslint-enable camelcase */

    it("verifies VSIX ZIP headers and SHA-256 checksums", () => {
        const fakeVsix = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("fake-vsix-payload")]);
        const sha = createHash("sha256").update(fakeVsix).digest("hex");

        expect(() => verifyVsixBytes(fakeVsix, sha)).to.not.throw();
        expect(() => verifyVsixBytes(fakeVsix, null)).to.not.throw();
        expect(() => verifyVsixBytes(fakeVsix, "0".repeat(64))).to.throw(/SHA-256/);
        expect(() => verifyVsixBytes(Buffer.from("not a zip"), null)).to.throw(/valid VSIX/);
    });
});
