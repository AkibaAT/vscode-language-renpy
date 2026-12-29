import { Problem, Project, Range, rangeOf, Script } from "src/analysis/project";
import { Span, Statement } from "src/parser/ast";
import { Chunk } from "src/parser/document";
import { findPythonErrors, PYTHON_312, PythonMode, PythonRules, pythonRules } from "src/parser/python/python-errors";

export interface PythonCheckItem {
    source: string;
    mode: PythonMode;
}

export interface PythonCheckIssue {
    start: number;
    end: number;
    message: string;
    needsNewer?: boolean;
}

/** Optional external Python syntax checker (e.g. persistent SDK Python worker). */
export interface PythonBatchChecker {
    readonly cacheKey: string;
    checkBatch(items: PythonCheckItem[], rules: PythonRules): Promise<PythonCheckIssue[][] | null>;
}

type Found = Span & Omit<Problem, keyof Range>;

const cache = new WeakMap<Statement[], { key: string; found: Found[] }>();

/** Reports Python syntax errors using the lightweight built-in fallback checker. */
export function pythonProblems(project: Project, script: Script): Problem[] {
    const { engineVersion } = project;
    // Ren'Py 7 runs Python 2.
    if (engineVersion && engineVersion.major < 8) return [];

    const key = `${String(engineVersion)}|fallback`;
    return script.document.chunks.flatMap((chunk) => {
        let known = cache.get(chunk.statements);
        if (known?.key !== key) {
            known = { key, found: fallbackErrorsOf(project, script, chunk) };
            cache.set(chunk.statements, known);
        }
        return toProblems(script, chunk, known.found);
    });
}

/**
 * Reports Python syntax errors using `checker` (when available) with automatic
 * fallback to the lightweight built-in checker.
 */
export async function pythonProblemsAsync(project: Project, script: Script, checker?: PythonBatchChecker): Promise<Problem[]> {
    const { engineVersion } = project;
    if (engineVersion && engineVersion.major < 8) return [];

    const checkerKey = checker?.cacheKey ?? "fallback";
    const key = `${String(engineVersion)}|${checkerKey}`;
    const uncached: { chunk: Chunk; spans: { start: number; end: number; mode: PythonMode }[]; items: PythonCheckItem[] }[] = [];

    for (const chunk of script.document.chunks) {
        if (cache.get(chunk.statements)?.key === key) continue;
        const source = script.document.source.slice(chunk.start, chunk.end);
        const spans = project
            .indexOf(script, chunk)
            .python.filter((span) => !chunk.issues.some(({ start, end }) => start <= span.end && end >= span.start))
            .map((span) => {
                if (span.mode === "eval") return span;
                // Include leading indentation on the first line so indented blocks keep uniform indent.
                const lineStart = span.start === 0 ? 0 : source.lastIndexOf("\n", span.start - 1) + 1;
                const prefix = source.slice(lineStart, span.start);
                return /^[ \t]+$/.test(prefix) ? { ...span, start: lineStart } : span;
            });
        const items = spans.map((span) => ({ source: source.slice(span.start, span.end), mode: span.mode }));
        uncached.push({ chunk, spans, items });
    }

    if (uncached.length > 0) {
        const allItems = uncached.flatMap((entry) => entry.items);
        if (allItems.length === 0) {
            for (const { chunk } of uncached) cache.set(chunk.statements, { key, found: [] });
        } else {
            const rules = pythonRules(engineVersion);
            const batchResults = checker ? await checker.checkBatch(allItems, rules) : null;

            if (batchResults && batchResults.length === allItems.length) {
                const newerMessage = `This Python syntax needs Ren'Py ${PYTHON_312} or newer. This project uses ${String(engineVersion)}.`;
                let cursor = 0;
                for (const { chunk, spans } of uncached) {
                    const found: Found[] = [];
                    for (const span of spans) {
                        const issues = batchResults[cursor++];
                        for (const issue of issues) {
                            const start = span.start + issue.start;
                            const end = span.start + issue.end;
                            const problem = issue.needsNewer
                                ? { message: newerMessage, code: "engine-version" as const }
                                : { message: issue.message, code: "python-syntax" as const };
                            found.push({ start, end, ...problem, severity: "error" });
                        }
                    }
                    cache.set(chunk.statements, { key, found });
                }
            } else {
                for (const { chunk } of uncached) {
                    cache.set(chunk.statements, { key: `${String(engineVersion)}|fallback`, found: fallbackErrorsOf(project, script, chunk) });
                }
            }
        }
    }

    return script.document.chunks.flatMap((chunk) => {
        const known = cache.get(chunk.statements);
        return known ? toProblems(script, chunk, known.found) : [];
    });
}

function toProblems(script: Script, chunk: Chunk, found: Found[]): Problem[] {
    return found.map(({ start, end, ...problem }) => ({ ...rangeOf(script, chunk.start, { start, end }), ...problem }));
}

function fallbackErrorsOf(project: Project, script: Script, chunk: Chunk): Found[] {
    const { engineVersion } = project;
    const source = script.document.source.slice(chunk.start, chunk.end);
    const rules = pythonRules(engineVersion);
    return project.indexOf(script, chunk).python.flatMap((span) => {
        if (chunk.issues.some(({ start, end }) => start <= span.end && end >= span.start)) return [];
        const errors = findPythonErrors(source, span, span.mode, rules);
        return errors.map(({ span: place, message }): Found => ({ ...place, message, code: "python-syntax", severity: "error" }));
    });
}
