import { Issue, Statement } from "./ast";
import { escapedNewline } from "./characters";
import { groupLogicalLines, LogicalLine, scanLogicalLines, scanRenPython } from "./logical-lines";
import { ScriptParser } from "./script-parser";
import { StatementRegistry } from "./statement-registry";

export interface Position {
    line: number;
    character: number;
}

/**
 * An outermost statement and the text up to the next one.
 *
 * Offsets in `statements` and `issues` count from `start`, so an edit
 * elsewhere only moves `start` and `line`.
 */
export interface Chunk {
    start: number;
    end: number;
    line: number;
    statements: Statement[];
    issues: Issue[];
    /** End of the first line of the first statement. */
    headerEnd: number;
    /** True when a string or bracket in it is never closed. */
    recovered: boolean;
    labelBefore: string | null;
    labelAfter: string | null;
    lines: LogicalLine[];
    lineStarts: number[] | null;
}

const CONTINUATION = /(?:elif|else|ELIF|ELSE)(?![\w])/y;

/** Incrementally parsed Ren'Py script document. */
export class ScriptDocument {
    private text: string;
    private parts: Chunk[] = [];

    // `isPython` is true for `_ren.py` files.
    constructor(
        source: string,
        private readonly registry: StatementRegistry,
        readonly isPython = false
    ) {
        this.text = source;
        this.reparse();
    }

    get source(): string {
        return this.text;
    }

    get chunks(): readonly Chunk[] {
        return this.parts;
    }

    /** False when recovery only inspected local chunks for an unclosed delimiter. */
    get isExact(): boolean {
        return !this.parts.some((chunk) => chunk.recovered);
    }

    /** Reparses the entire document from scratch. */
    reparse(): void {
        this.parts = this.scan(0, this.text.length);
        this.parseChunks(0, this.parts.length);
        this.place(0);
    }

    /** Applies an edit and incrementally reparses affected statements. */
    edit(start: number, end: number, replacement: string): void {
        const delta = replacement.length - (end - start);
        this.text = this.text.slice(0, start) + replacement + this.text.slice(end);
        if (this.isPython || this.parts.length === 0) {
            this.reparse();
            return;
        }

        const { parts } = this;
        let first = this.chunkIndexAt(Math.max(0, start - 1));
        let last = this.chunkIndexAt(end);
        // A changed first line may now belong to the statement before.
        if (first > 0 && start <= parts[first].start + parts[first].headerEnd) first--;
        // Include any earlier recovered chunk whose unclosed delimiter this edit may close.
        for (let i = 0; i < first; i++) {
            if (parts[i].recovered) {
                first = i;
                break;
            }
        }

        const from = parts[first].start;
        const rangeEnd = () => (last + 1 < parts.length ? parts[last + 1].start + delta : this.text.length);
        while (last + 1 < parts.length && (this.joinsNextLine(rangeEnd()) || this.startsContinuation(rangeEnd()))) last++;

        const replaced = this.scan(from, rangeEnd());
        const tail = parts.slice(last + 1);
        for (const chunk of tail) {
            chunk.start += delta;
            chunk.end += delta;
        }
        this.parts = [...parts.slice(0, first), ...replaced, ...tail];
        this.parseChunks(first, first + replaced.length);
        this.place(first);
    }

    /** Parses with the registry's current statements. */
    refresh(): void {
        this.parseChunks(0, this.parts.length);
    }

    /** Issues with offsets into the whole text. */
    issues(): Issue[] {
        return this.parts.flatMap(({ start, issues }) => issues.map((issue) => ({ ...issue, start: issue.start + start, end: issue.end + start })));
    }

    positionAt(offset: number): Position {
        const chunk = this.parts[this.chunkIndexAt(offset)];
        if (!chunk) return { line: 0, character: 0 };
        const starts = this.lineStarts(chunk);
        const index = lastAtOrBefore(starts.length, (at) => starts[at] <= offset - chunk.start);
        return { line: chunk.line + index, character: offset - chunk.start - starts[index] };
    }

    offsetAt({ line, character }: Position): number {
        const chunk = this.parts[lastAtOrBefore(this.parts.length, (at) => this.parts[at].line <= line)];
        if (!chunk) return 0;
        const starts = this.lineStarts(chunk);
        const index = line - chunk.line;
        if (index >= starts.length) return this.text.length;
        let next = index + 1 < starts.length ? starts[index + 1] - 1 : chunk.end - chunk.start;
        if (next > starts[index] && this.text.charCodeAt(chunk.start + next - 1) === 13) next--;
        return chunk.start + Math.min(starts[index] + character, next);
    }

    chunkIndexAt(offset: number): number {
        return lastAtOrBefore(this.parts.length, (at) => this.parts[at].start <= offset);
    }

    private joinsNextLine(end: number): boolean {
        return escapedNewline(this.text, end - 2) === 2 || escapedNewline(this.text, end - 3) === 3;
    }

    private startsContinuation(at: number): boolean {
        let pos = at;
        while (pos < this.text.length && (this.text[pos] === " " || this.text[pos] === "\t")) pos++;
        CONTINUATION.lastIndex = pos;
        return CONTINUATION.test(this.text);
    }

    private scan(from: number, to: number): Chunk[] {
        const scanLines = (recover: boolean) => (this.isPython ? scanRenPython(this.text, recover) : scanLogicalLines(this.text, from, to, recover));
        let result = scanLines(false);
        if (!result.closed) result = scanLines(true);

        const { issues } = result;
        const roots = groupLogicalLines(result.lines, issues);
        const chunks: Chunk[] = [];
        for (const line of roots) {
            CONTINUATION.lastIndex = line.start;
            const previous = chunks[chunks.length - 1];
            if (previous && CONTINUATION.test(this.text)) {
                previous.lines.push(line);
                continue;
            }
            const start = previous ? this.text.lastIndexOf("\n", line.start) + 1 : from;
            if (previous) previous.end = start;
            chunks.push(newChunk(start, to, line));
        }
        if (chunks.length === 0) chunks.push(newChunk(from, to, null));

        let index = 0;
        for (const issue of issues.sort((a, b) => a.start - b.start)) {
            while (index + 1 < chunks.length && chunks[index + 1].start <= issue.start) index++;
            const chunk = chunks[index];
            chunk.issues.push({ ...issue, start: issue.start - chunk.start, end: issue.end - chunk.start });
            if (!result.closed && issue.code === "lexical") chunk.recovered = true;
        }
        for (const chunk of chunks) {
            rebase(chunk.lines, chunk.start);
            chunk.headerEnd = chunk.lines[0]?.end ?? chunk.end - chunk.start;
        }
        return chunks;
    }

    // Reparse the edited range and downstream chunks if the enclosing label changed.
    private parseChunks(from: number, to: number): void {
        let label = from > 0 ? this.parts[from - 1].labelAfter : null;
        for (let index = from; index < this.parts.length; index++) {
            const chunk = this.parts[index];
            if (index >= to && chunk.labelBefore === label) return;
            const parser = new ScriptParser(this.registry, label);
            const scanIssues = chunk.issues.filter((issue) => issue.scanned);
            chunk.labelBefore = label;
            chunk.issues = scanIssues;
            chunk.statements = parser.parse(this.text.slice(chunk.start, chunk.end), chunk.lines, chunk.issues);
            label = parser.globalLabel;
            chunk.labelAfter = label;
        }
    }

    // Recomputes line numbers starting at chunk index `from`.
    private place(from: number): void {
        for (let index = from; index < this.parts.length; index++) {
            const previous = this.parts[index - 1];
            this.parts[index].line = previous ? previous.line + this.lineStarts(previous).length - 1 : 0;
        }
    }

    private lineStarts(chunk: Chunk): number[] {
        if (chunk.lineStarts) return chunk.lineStarts;
        const starts = [0];
        for (let at = this.text.indexOf("\n", chunk.start); at >= 0 && at < chunk.end; at = this.text.indexOf("\n", at + 1)) {
            starts.push(at + 1 - chunk.start);
        }
        chunk.lineStarts = starts;
        return starts;
    }
}

function newChunk(start: number, end: number, line: LogicalLine | null): Chunk {
    return {
        start,
        end,
        line: 0,
        statements: [],
        issues: [],
        headerEnd: 0,
        recovered: false,
        labelBefore: null,
        labelAfter: null,
        lines: line ? [line] : [],
        lineStarts: null,
    };
}

function rebase(lines: LogicalLine[], base: number): void {
    for (const line of lines) {
        line.start -= base;
        line.end -= base;
        rebase(line.children, base);
    }
}

function lastAtOrBefore(length: number, matches: (index: number) => boolean): number {
    let low = 0;
    let high = length - 1;
    while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (matches(middle)) low = middle;
        else high = middle - 1;
    }
    return low;
}
