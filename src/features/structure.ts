import { Range, Script } from "src/analysis/project";
import { Chunk, Position } from "src/parser/document";
import { LogicalLine } from "src/parser/logical-lines";

interface Fold {
    startLine: number;
    endLine: number;
    kind: "comment" | "region" | null;
}

/** Computes folding ranges for blocks, multiline statements, comments, and regions. */
export function folds({ document }: Script): Fold[] {
    const found: Fold[] = [];
    const lineOf = (chunk: Chunk, offset: number) => document.positionAt(chunk.start + offset).line;
    const add = (startLine: number, endLine: number, kind: Fold["kind"] = null) => {
        if (endLine > startLine) found.push({ startLine, endLine, kind });
    };

    const visit = (chunk: Chunk, line: LogicalLine) => {
        add(lineOf(chunk, line.start), lineOf(chunk, blockEnd(line)));
        line.children.forEach((child) => visit(chunk, child));
    };
    for (const chunk of document.chunks) chunk.lines.forEach((line) => visit(chunk, line));

    const regions: number[] = [];
    const lines = document.source.split("\n");
    let commentStart = -1;
    lines.push("");
    lines.forEach((line, number) => {
        const isComment = /^\s*#/.test(line);
        const marker = isComment ? /^\s*#\s*(region|endregion)\b/.exec(line)?.[1] : undefined;
        if (marker === "region") regions.push(number);
        if (marker === "endregion" && regions.length > 0) add(regions.pop()!, number, "region");
        if (isComment && !marker) {
            if (commentStart < 0) commentStart = number;
        } else if (commentStart >= 0) {
            add(commentStart, number - 1, "comment");
            commentStart = -1;
        }
    });
    return found;
}

function blockEnd(line: LogicalLine): number {
    const last = line.children[line.children.length - 1];
    return last ? blockEnd(last) : line.end;
}

/** Computes nested selection ranges from the word up to the full script. */
export function selectionRanges({ document }: Script, position: Position): Range[] {
    const { source } = document;
    const offset = document.offsetAt(position);
    const spans: [number, number][] = [];

    const word = /[\p{L}\p{N}_]*$/u.exec(source.slice(Math.max(0, offset - 200), offset))![0].length;
    const rest = /^[\p{L}\p{N}_]*/u.exec(source.slice(offset, offset + 200))![0].length;
    if (word + rest > 0) spans.push([offset - word, offset + rest]);

    const chunk = document.chunks[document.chunkIndexAt(offset)];
    const inner: [number, number][] = [];
    let siblings = chunk?.lines ?? [];
    while (siblings.length > 0) {
        const line = siblings.find((entry) => chunk.start + entry.start <= offset && offset <= chunk.start + blockEnd(entry));
        if (!line) break;
        const start = chunk.start + line.start;
        inner.unshift([start, chunk.start + line.end], [start, chunk.start + blockEnd(line)]);
        if (offset <= chunk.start + line.end) break;
        siblings = line.children;
        if (siblings.length > 0) inner.unshift([chunk.start + siblings[0].start, chunk.start + blockEnd(siblings[siblings.length - 1])]);
    }
    spans.push(...inner, [0, source.length]);

    const ranges: [number, number][] = [];
    for (const [start, end] of spans) {
        if (start > offset || end < offset) continue;
        const last = ranges[ranges.length - 1];
        if (!last || (start <= last[0] && end >= last[1] && (start < last[0] || end > last[1]))) ranges.push([start, end]);
    }
    return ranges.map(([start, end]) => ({ start: document.positionAt(start), end: document.positionAt(end) }));
}
