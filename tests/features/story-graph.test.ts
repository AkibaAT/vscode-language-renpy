import { expect } from "chai";

import { storyGraph } from "src/features/story-graph";

import { Files, open } from "../scripts";

/** Edges as `from -> to (condition)`, by the titles of their nodes. */
function edges(files: Files | string): string[] {
    const { nodes, edges: all } = storyGraph(open(files).project);
    const title = (id: string) => nodes.find((node) => node.id === id)!.title;
    return all.map(({ from, to, condition }) => `${title(from)} -> ${title(to)}${condition ? ` (${condition})` : ""}`);
}

function marked(files: Files | string, mark: "isEnding" | "returns" | "isReachable"): string[] {
    return storyGraph(open(files).project)
        .nodes.filter((node) => node[mark])
        .map(({ title }) => title);
}

describe("story graph", () => {
    it("links menu choices between labels", () => {
        const source = [
            "label start:",
            "    menu:",
            '        "Where to?"',
            '        "{b}Home{/b}":',
            "            jump home",
            '        "Work" if is_monday:',
            '            "Off you go."',
            "    return",
            "label home:",
            "    return",
        ].join("\n");
        expect(edges(source)).to.deep.equal(["start -> Home", "Home -> home", "start -> Work (if is_monday)"]);
        expect(storyGraph(open(source).project).nodes[0]).to.include({ title: "start", prompt: "Where to?", isStart: true, words: 3 });
        expect(marked(source, "isEnding")).to.deep.equal(["Work", "home"]);
    });

    it("creates separate nodes for subsequent menus in a label", () => {
        const menu = (a: string, b: string) => `    menu:\n        "${a}":\n            pass\n        "${b}":\n            pass\n`;
        const source = `label start:\n${menu("A", "B")}${menu("C", "D")}    jump start\n`;
        expect(edges(source)).to.deep.equal([
            "start -> A",
            "start -> B",
            "A -> Menu",
            "B -> Menu",
            "Menu -> C",
            "Menu -> D",
            "C -> start",
            "D -> start",
        ]);
    });

    it("follows conditions", () => {
        const source = [
            "label start:",
            "    if points > 3:",
            "        jump good",
            "    elif points:",
            "        $ points = 0",
            "    jump bad",
            "label good:",
            "    if points:",
            "        $ points = 1",
            "    jump bad",
            "label bad:",
            "    pass",
        ].join("\n");
        expect(edges(source)).to.deep.equal(["start -> good (if points > 3)", "start -> bad (if points or else)", "good -> bad"]);
    });

    it("connects fall-through labels sequentially", () => {
        expect(edges("label a:\n    pass\ndefine x = 1\nlabel b:\n    return\nlabel c:\n    pass\n")).to.deep.equal(["a -> b"]);
    });

    it("follows screens and Python code", () => {
        const source = [
            "screen inner():",
            '    textbutton "Go" action Jump("shop")',
            "screen map():",
            "    use inner",
            "label start:",
            "    call screen map",
            '    $ renpy.call("nap")',
            '    $ renpy.jump("shop")',
            "label shop:",
            "    return",
            "label nap:",
            "    return",
        ].join("\n");
        expect(edges(source)).to.deep.equal(["map -> shop", "start -> map", "start -> nap", "start -> shop"]);
        expect(marked(source, "isEnding")).to.deep.equal(["shop"]);
        expect(marked(source, "returns")).to.deep.equal(["nap"]);
    });

    it("marks missing and dynamic targets", () => {
        const { nodes } = storyGraph(open('label start:\n    if a:\n        jump nowhere\n    jump expression "day" + str(day)\n').project);
        expect(nodes.map(({ kind, title }) => `${kind} ${title}`)).to.deep.equal(["label start", 'dynamic "day" + str(day)', "missing nowhere"]);
    });

    it("treats expression jump targets as reaching all labels", () => {
        const source = "label start:\n    call expression name\n    return\nlabel a:\n    return\n";
        expect(marked(source, "isReachable")).to.deep.equal(["start", "name", "a"]);
    });

    it("marks unreachable labels", () => {
        const files = {
            "a.rpy": "label start:\n    call b\n    return\nlabel b:\n    return\nlabel old:\n    jump older\nlabel older:\n    return\n",
            "b.rpy": 'label after_load:\n    return\nlabel extra:\n    return\nscreen extras():\n    textbutton "Extra" action Start("extra")\n',
        };
        const nodes = storyGraph(open(files).project).nodes;
        const entry = (title: string) => nodes.find((node) => node.title === title)?.entry;
        expect(marked(files, "isReachable")).to.deep.equal(["start", "b", "after_load", "extra"]);
        expect(marked(files, "isEnding")).to.deep.equal(["start", "extra"]);
        expect(entry("after_load")).to.equal("hook");
        expect(entry("extra")).to.equal("screen");
        expect(entry("b")).to.equal(null);
        expect(entry("old")).to.equal(null);
    });

    it("points missing nodes to the exact jump or call line", () => {
        const source = ["label start:", '    "One."', '    "Two."', "    call missing_target", "    return"].join("\n");
        const missing = storyGraph(open(source).project).nodes.find((node) => node.kind === "missing");
        expect(missing).to.include({ title: "missing_target", line: 3 });
    });

    it("links screen-triggered labels and records screen node definition lines", () => {
        const uncalled = storyGraph(
            open({
                "a.rpy": 'screen menu_x():\n    textbutton "Go" action Start("bonus")\nlabel start:\n    return\nlabel bonus:\n    return\n',
            }).project
        );
        expect(uncalled.nodes.find((node) => node.title === "bonus")).to.include({ isReachable: true, entry: "screen" });

        const shown = storyGraph(
            open({
                "a.rpy":
                    '\nscreen menu_x():\n    textbutton "Go" action Jump("bonus")\nlabel start:\n    call screen menu_x\nlabel bonus:\n    return\n',
            }).project
        );
        const screenNode = shown.nodes.find((node) => node.kind === "screen" && node.title === "menu_x");
        expect(screenNode).to.include({ line: 1, isReachable: true });
        expect(shown.edges.some((edge) => edge.from === screenNode?.id && edge.to === "label:bonus")).to.equal(true);
    });

    it("classifies multiline renpy.call() in Python blocks as call edges", () => {
        const source = 'label start:\n    python:\n        renpy.call(\n            "sub"\n        )\n    return\nlabel sub:\n    return\n';
        const graph = storyGraph(open(source).project);
        const edge = graph.edges.find((e) => e.from === "label:start" && e.to === "label:sub");
        expect(edge?.kind).to.equal("call");
    });

    it("ignores read-only label and screen queries when building edges and entry points", () => {
        const source = [
            "screen status():",
            '    if renpy.has_label("secret") and renpy.seen_label("secret"):',
            '        textbutton "Close" action Hide("other")',
            "label start:",
            '    if renpy.has_label("secret"):',
            "        pass",
            "    return",
            "label secret:",
            "    return",
        ].join("\n");
        const graph = storyGraph(open(source).project);
        const secret = graph.nodes.find((node) => node.title === "secret");
        expect(secret).to.include({ isReachable: false, entry: null });
        expect(graph.edges.some((edge) => edge.to === "label:secret")).to.equal(false);
    });
});
