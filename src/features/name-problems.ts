import { basename, Found, Problem, Project, Range, rangeOf, Script } from "src/analysis/project";
import { Span, Statement } from "src/parser/ast";
import { engineNames, obsoleteNames } from "src/parser/grammar";
import { PYTHON_2_BUILTINS, PYTHON_BUILTINS } from "src/parser/python/constants";
import { walk } from "src/parser/walk";

import { engineEntry, engineTransitions } from "./engine-reference";

type Level = "Error" | "Warning" | "Disabled";

/** Feature toggles for `renpy.diagnostics` name checks. */
export interface CheckSettings {
    warnOnObsoleteMethods: boolean;
    warnOnUndefinedPersistents: boolean;
    warnOnUndefinedStoreVariables: boolean;
    warnOnReservedVariableNames: boolean;
    warnOnInvalidVariableNames: boolean;
    warnOnIndentationAndSpacingIssues: Level;
    warnOnInvalidFilenameIssues: Level;
}

export const defaultChecks: CheckSettings = {
    warnOnObsoleteMethods: true,
    warnOnUndefinedPersistents: true,
    warnOnUndefinedStoreVariables: true,
    warnOnReservedVariableNames: true,
    warnOnInvalidVariableNames: true,
    warnOnIndentationAndSpacingIssues: "Error",
    warnOnInvalidFilenameIssues: "Error",
};

const IGNORED_FILE_NAME = /^\s*#\s*@Ren'?Py-Filename\s*:\s*(?:Ignore|Disable)/i;

const engineVariables = new Set([...engineNames.store, ...engineNames.variables, ...engineTransitions]);

/** Validates symbol and file names against Ren'Py rules and project definitions. */
export function nameProblems(project: Project, script: Script, settings: CheckSettings): Problem[] {
    if (project.isEngine) return [];
    const problems = fileNameProblems(script, settings.warnOnInvalidFilenameIssues);
    for (const { start, statements } of script.document.chunks) {
        walk(statements, (statement) => {
            for (const { span, ...problem } of definitionProblems(project, statement, settings)) {
                problems.push({ ...rangeOf(script, start, span), ...problem });
            }
        });
    }
    for (const found of project.occurrencesIn(script)) {
        const problem = useProblem(project, found, settings);
        if (problem) problems.push(problem);
    }
    return problems;
}

/** Maps indentation tab diagnostics to the configured severity. */
export function withTabLevel(problems: Problem[], script: Script, level: Level): Problem[] {
    if (level === "Error") return problems;
    const { document } = script;
    return problems.flatMap((problem) => {
        if (problem.code !== "tab") return problem;
        const line = document.offsetAt({ line: problem.start.line, character: 0 });
        if (document.source.slice(line, document.offsetAt(problem.start)).trim() !== "") return problem;
        return level === "Warning" ? { ...problem, severity: "warning" } : [];
    });
}

function fileNameProblems(script: Script, level: Level): Problem[] {
    const { document, path } = script;
    const name = basename(path);
    if (level === "Disabled" || (/^[\p{L}\p{N}]/u.test(name) && !name.startsWith("00"))) return [];
    const newline = document.source.indexOf("\n");
    const end = newline < 0 ? document.source.length : newline;
    if (IGNORED_FILE_NAME.test(document.source.slice(0, end))) return [];
    return [
        {
            ...rangeOf(script, 0, { start: 0, end }),
            message: `Ren'Py reserves file names like '${name}'. Start the name with a letter or number, but not with '00'.`,
            severity: level === "Warning" ? "warning" : "error",
            code: "file-name",
        },
    ];
}

type NameProblem = { span: Span } & Omit<Problem, keyof Range>;

function definitionProblems(project: Project, statement: Statement, settings: CheckSettings): NameProblem[] {
    if (statement.kind !== "define" && statement.kind !== "default") return [];
    const { path, priority } = statement;
    const names = path[0]?.text === "store" ? path.slice(1) : path;
    if (names.length === 0) return [];
    const warning = (span: Span, message: string): NameProblem => ({ span, message, severity: "warning", code: "reserved-name" });

    if (settings.warnOnInvalidVariableNames && priority?.end === path[0].start) {
        const span = { start: priority.start, end: path[0].end };
        return [warning(span, `Names cannot start with a digit. Ren'Py reads this as '${path[0].text}' with priority ${priority.text}.`)];
    }
    if (names.length > 1) return [];
    const [name] = names;
    if (settings.warnOnInvalidVariableNames && /^_(?!_)/.test(name.text) && !engineEntry(name.text) && !engineVariables.has(name.text)) {
        return [warning(name, `Ren'Py reserves names that start with an underscore, such as '${name.text}'.`)];
    }
    const isBuiltin = PYTHON_BUILTINS.has(name.text) || (project.engineVersion?.major === 7 && PYTHON_2_BUILTINS.has(name.text));
    if (!settings.warnOnReservedVariableNames || !isBuiltin) return [];
    return [warning(name, `'${name.text}' is a Python built-in. Code that needs the built-in gets this variable instead.`)];
}

function useProblem(project: Project, { script, chunk, occurrence }: Found, settings: CheckSettings): Problem | null {
    const { key, role, start, end } = occurrence;
    if (!key.startsWith("store:") || (role !== "reference" && role !== "qualifier")) return null;
    const name = key.slice(6);

    if (settings.warnOnObsoleteMethods && obsoleteNames.has(name) && !project.isAssigned(key)) {
        const { source } = script.document;
        const isWritten = source.startsWith(name, chunk.start + end - name.length);
        const span = { start: isWritten ? end - name.length : start, end };
        return { ...rangeOf(script, chunk.start, span), message: `${name} is obsolete.`, severity: "warning", code: "obsolete" };
    }

    if (project.hasHiddenScripts) return null;
    const persistent = /^persistent\.([^_.][^.]*)$/.exec(name)?.[1];
    if (persistent) {
        if (!settings.warnOnUndefinedPersistents || project.isAssigned(key)) return null;
        const message = `No script gives '${name}' a value.`;
        return { ...rangeOf(script, chunk.start, occurrence), message, severity: "warning", code: "undefined-variable" };
    }

    if (!settings.warnOnUndefinedStoreVariables || name.includes(".") || name.startsWith("_")) return null;
    if (!/(?:^|[^\w.]|\brenpy\.)store\.$/.test(script.document.source.slice(Math.max(0, chunk.start + start - 13), chunk.start + start))) return null;
    if (engineVariables.has(name) || engineEntry(name) || PYTHON_BUILTINS.has(name) || project.isAssigned(key)) return null;
    return {
        ...rangeOf(script, chunk.start, occurrence),
        message: `'store.${name}' is not defined.`,
        severity: "warning",
        code: "undefined-variable",
    };
}
