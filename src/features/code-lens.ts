import { Location, Project, Range, rangeOf, Script } from "src/analysis/project";
import { Span } from "src/parser/ast";
import { walk } from "src/parser/walk";

import { characterName, isReturnLabel, nameOf } from "./declarations";

interface ReferenceLens extends Range {
    references: Location[];
    /** Label name when runnable from this lens. */
    label: string | null;
}

interface SpeakerHint {
    /** The end of the speaker's variable. */
    line: number;
    character: number;
    name: string;
}

/** Computes reference-count code lenses for labels, screens, and transforms. */
export function referenceLenses(project: Project, script: Script): ReferenceLens[] {
    const lenses: ReferenceLens[] = [];
    for (const { chunk, occurrence } of project.occurrencesIn(script)) {
        const { key, kind, role } = occurrence;
        if (role !== "definition" || (kind !== "label" && kind !== "screen" && kind !== "transform") || isReturnLabel(key)) continue;
        lenses.push({
            ...rangeOf(script, chunk.start, occurrence),
            references: project.referencesTo(project.canonical(key)),
            label: kind === "label" ? nameOf(key) : null,
        });
    }
    return lenses;
}

/** Computes inline speaker-name inlay hints for character variables. */
export function speakerHints(project: Project, script: Script, fromLine: number, toLine: number): SpeakerHint[] {
    const { document } = script;
    const hints: SpeakerHint[] = [];
    for (const chunk of document.chunks) {
        if (chunk.line > toLine) break;
        if (document.positionAt(chunk.end).line < fromLine) continue;
        const hint = (who: Span) => {
            const variable = document.source.slice(chunk.start + who.start, chunk.start + who.end);
            const [character] = /^[\w.]+$/.test(variable) ? project.lookup(project.canonical(`store:${variable}`)) : [];
            const name = character?.occurrence.kind === "character" ? characterName(character) : null;
            const position = document.positionAt(chunk.start + who.end);
            const isVisible = position.line >= fromLine && position.line <= toLine;
            if (name && isVisible && name.toLowerCase() !== variable.toLowerCase()) hints.push({ ...position, name });
        };
        walk(chunk.statements, (node) => {
            if (node.kind === "say" && node.who) hint(node.who);
        });
    }
    return hints;
}
