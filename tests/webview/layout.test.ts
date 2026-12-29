import { expect } from "chai";
import { Uri, Webview } from "vscode";

import { StoryEdge, StoryGraph, StoryNode } from "src/features/story-graph";
import { layout } from "src/webview/layout";
import { partAround } from "src/webview/part";
import { webviewPage } from "src/webview-page";

function graph(ids: string[], links: [string, string][]): StoryGraph {
    const state = { prompt: null, file: "a.rpy", line: 0, words: 0, isEnding: false, returns: false, isReachable: true, entry: null };
    const nodes = ids.map((id): StoryNode => ({ id, kind: "label", title: id, isStart: id === "start", ...state }));
    return { nodes, edges: links.map(([from, to]): StoryEdge => ({ from, to, kind: "jump", condition: from === "start" ? "if x" : null })) };
}

const place = (story: StoryGraph) =>
    layout(
        story,
        () => ({ width: 100, height: 40 }),
        ({ condition }) => (condition ? { width: 60, height: 20 } : null)
    );

describe("graph layout", () => {
    it("lays out nodes top-to-bottom without overlaps", () => {
        const story = graph(
            ["x", "y", "start", "a", "b", "end"],
            [
                ["start", "a"],
                ["start", "b"],
                ["a", "end"],
                ["b", "end"],
                ["end", "a"],
                ["x", "y"],
            ]
        );
        const { nodes, edges, width, height } = place(story);
        const at = new Map(nodes.map((node) => [node.node.id, node]));
        for (const [upper, lower] of [
            ["start", "a"],
            ["start", "b"],
            ["b", "end"],
            ["end", "x"],
        ]) {
            expect(at.get(upper)!.y, `${upper} above ${lower}`).to.be.lessThan(at.get(lower)!.y);
        }
        expect(at.get("a")!.x, "script order").to.be.lessThan(at.get("b")!.x);
        for (const [index, a] of nodes.entries()) {
            expect(a.x - 50 >= -1 && a.x + 50 <= width + 1 && a.y - 20 >= -1 && a.y + 20 <= height + 1, `${a.node.id} is inside`).to.equal(true);
            for (const b of nodes.slice(index + 1)) {
                expect(Math.abs(a.x - b.x) >= 100 || Math.abs(a.y - b.y) >= 40, `${a.node.id} next to ${b.node.id}`).to.equal(true);
            }
        }
        expect(edges.map(({ label }) => label !== null)).to.deep.equal([true, true, false, false, false, false]);
    });

    it("extracts local subgraph for large graphs", () => {
        const ids = [...Array(1000).keys()].map((index) => `n${index}`);
        const story = graph(
            ids,
            ids.slice(1).map((id, index) => [`n${index}`, id])
        );
        const part = partAround(story, "n500");
        expect(part.nodes).to.have.length(250);
        expect(part.nodes.map(({ id }) => id)).to.include.members(["n400", "n500", "n600"]);
        expect(part.edges).to.have.length(249);
        expect([...part.hidden.values()]).to.deep.equal([1, 1]);
        expect(partAround(graph(["a"], []), "a").nodes).to.have.length(1);
    });

    it("handles empty graphs without crashing", () => {
        const result = place({ nodes: [], edges: [] });
        expect(result).to.deep.equal({ nodes: [], edges: [], width: 0, height: 0 });
    });
});

describe("webviewPage CSP", () => {
    it("omits unsafe-inline, emits a script nonce, and escapes the title", () => {
        const webview = {
            cspSource: "https://example.vscode-cdn.net",
            asWebviewUri: (uri: Uri) => uri,
        } as unknown as Webview;
        const html = webviewPage(webview, Uri.file("/ext/dist/webview"), {
            title: "<script>alert(1)</script>",
            style: "panel-base.css",
            script: "translations.js",
        });
        expect(html).to.include("style-src https://example.vscode-cdn.net;");
        expect(html).to.not.include("unsafe-inline");
        expect(html).to.match(/script-src 'nonce-[0-9a-f]{32}'/);
        expect(html).to.include("<title>&lt;script&gt;alert(1)&lt;/script&gt;</title>");
    });
});
