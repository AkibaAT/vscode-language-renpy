import { Edit, Problem, Range, Script } from "src/analysis/project";
import { walk } from "src/parser/walk";

export interface CodeFix {
    title: string;
    kind: "quickfix";
    edits: Edit[];
}

/** Returns quick fixes for undefined labels and screens. */
export function fixesFor({ path, document }: Script, code: Problem["code"], range: Range): CodeFix[] {
    if (path.endsWith("_ren.py")) return [];
    if (code !== "undefined-label" && code !== "undefined-screen") return [];
    const { source } = document;
    let startOffset = document.offsetAt(range.start);
    const endOffset = document.offsetAt(range.end);
    if (code === "undefined-label") {
        // Undefined local/dotted label diagnostics only span the trailing segment; include any leading `parent.` or `.`.
        while (startOffset > 0 && /[\p{L}\p{N}_.]/u.test(source[startOffset - 1])) startOffset--;
    }
    const raw = source.slice(startOffset, endOffset);
    let name = raw.replace(/^.*[^\p{L}\p{N}_.]/u, "");
    if (code === "undefined-label" && name.startsWith(".")) {
        const parent = findEnclosingLabel(document, startOffset);
        if (!parent) return [];
        name = `${parent}${name}`;
    }
    const pattern = code === "undefined-label" ? /^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)?$/u : /^[\p{L}_][\p{L}\p{N}_]*$/u;
    if (!pattern.test(name)) return [];
    const kind = code === "undefined-label" ? "label" : "screen";
    const text = kind === "label" ? `label ${name}:\n    return\n` : `screen ${name}():\n    pass\n`;
    return [{ title: `Create ${kind} '${name}'`, kind: "quickfix", edits: [append(path, source, document.positionAt(source.length), text)] }];
}

function findEnclosingLabel(document: Script["document"], offset: number): string | null {
    const chunk = document.chunks[document.chunkIndexAt(offset)];
    if (!chunk) return null;
    const localOffset = offset - chunk.start;
    let label = chunk.labelBefore;
    walk(chunk.statements, (statement) => {
        if (statement.start > localOffset) return;
        if (statement.kind === "label" && statement.name && !statement.name.text.startsWith(".")) {
            label = statement.name.text.split(".")[0];
        }
    });
    return label;
}

function append(path: string, source: string, end: Range["end"], text: string): Edit {
    const gap = source.endsWith("\n\n") ? "" : source.endsWith("\n") ? "\n" : "\n\n";
    return { path, start: end, end, text: gap + text };
}
