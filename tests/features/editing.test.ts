import { expect } from "chai";

import { Edit, Script } from "src/analysis/project";
import { fixesFor } from "src/features/code-actions";

import { open } from "../scripts";

function apply({ document }: Script, edits: Edit[]): string {
    const at = (edit: Edit) => document.offsetAt(edit.start);
    return [...edits]
        .sort((a, b) => at(b) - at(a))
        .reduce((text, edit) => text.slice(0, at(edit)) + edit.text + text.slice(document.offsetAt(edit.end)), document.source);
}

describe("code actions", () => {
    it("offers quick fixes to create missing labels and screens", () => {
        const { script } = open("label a:\n    jump b\n");
        const range = { start: { line: 1, character: 9 }, end: { line: 1, character: 10 } };
        const [fix] = fixesFor(script, "undefined-label", range);
        expect(apply(script, fix.edits)).to.equal("label a:\n    jump b\n\nlabel b:\n    return\n");
        expect(fixesFor(script, "undefined-image", range)).to.deep.equal([]);

        const { project: dottedProject, script: dotted } = open("label a:\n    jump a.sub\n");
        const [dottedProblem] = dottedProject.problems(dotted.path);
        const [dottedFix] = fixesFor(dotted, dottedProblem.code, dottedProblem);
        expect(apply(dotted, dottedFix.edits)).to.equal("label a:\n    jump a.sub\n\nlabel a.sub:\n    return\n");

        const { project: localProject, script: localScript } = open("label a:\n    jump .sub\n");
        const [localProblem] = localProject.problems(localScript.path);
        const [localFix] = fixesFor(localScript, localProblem.code, localProblem);
        expect(apply(localScript, localFix.edits)).to.equal("label a:\n    jump .sub\n\nlabel a.sub:\n    return\n");

        const { project: secondProject, script: secondScript } = open("label first:\n    return\n\nlabel second:\n    jump .missing\n");
        const [secondProblem] = secondProject.problems(secondScript.path);
        const [secondFix] = fixesFor(secondScript, secondProblem.code, secondProblem);
        expect(apply(secondScript, secondFix.edits)).to.equal(
            "label first:\n    return\n\nlabel second:\n    jump .missing\n\nlabel second.missing:\n    return\n"
        );
    });
});
