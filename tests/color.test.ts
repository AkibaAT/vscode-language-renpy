import { expect } from "chai";

import { colorPresentations, documentColors } from "src/features/colors";

import { open } from "./scripts";

function colors(content: string): string[] {
    const { script } = open(content);
    const { document } = script;
    return documentColors(script).map(({ start, end, color: { red, green, blue, alpha } }) => {
        const parts = [red, green, blue, alpha].map((part) => Math.round(part * 255));
        const text = document.source.slice(document.offsetAt(start), document.offsetAt(end));
        return `${start.line}:${text} ${parts.join(" ")}`;
    });
}

describe("colors", () => {
    it("parses hexadecimal colors and ignores comments", () => {
        expect(
            colors(
                '# define skipped = "#abc"\ndefine a = "#f00" # "#00f"\ndefine b = \'#00ff0080\' + "#fff"\ndefine c = "not # a comment" # color=(1, 2, 3)\n'
            )
        ).to.deep.equal(['1:"#f00" 255 0 0 255', "2:'#00ff0080' 0 255 0 128", '2:"#fff" 255 255 255 255']);
    });

    it("parses numeric RGB tuples", () => {
        expect(colors("define a = Color((255, 128, 0))\ndefine b = Color((10, 20, 30, 51))\n")).to.deep.equal([
            "0:(255, 128, 0) 255 128 0 255",
            "1:(10, 20, 30, 51) 10 20 30 51",
        ]);
        expect(colors("    text 'a' color=(100, 99, 16)\n    color = (0, 0, 255, 255)\n")).to.deep.equal([
            "0:color=(100, 99, 16) 100 99 16 255",
            "1:color = (0, 0, 255, 255) 0 0 255 255",
        ]);
        expect(colors("Color(rgb=(1.0, .2, 0))\n")).to.deep.equal(["0:rgb=(1.0, .2, 0) 255 51 0 255"]);
        expect(colors("color((10, 20, 30))\ncolor=(300, 0, 0)\nrgb=(2.0, 0.0, 0.0)\nColor((1, 2, 3, ))\n")).to.deep.equal([]);
        expect(colors("my_rgb=(0.5, 0.5, 0.5)\nbg_color=(10, 20, 30)\nMyColor((10, 20, 30))\n")).to.deep.equal([]);
    });

    it("preserves original color format on edit", () => {
        const { script } = open('"#f00" "#ff000080" Color((255, 0, 0)) rgb=(1.0, 0.0, 0.0) rgb=(0.0001, 0.5, 0.0)');
        const labels = documentColors(script).map(({ start, end, color }) => colorPresentations(script, { start, end }, color)[0].label);
        expect(labels).to.deep.equal(['"#ff0000"', '"#ff000080"', "(255, 0, 0, 255)", "rgb=(1.0, 0.0, 0.0)", "rgb=(0.0001, 0.5, 0.0)"]);
    });
});
