export interface DialogueEntry {
    id: string;
    path: string;
    line: number;
    who: string | null;
    prefix: string;
    text: string;
    code: string;
    /** Target line preserving `nointeract`, say arguments, and `with` clauses when present. */
    stub?: string;
}

export interface LanguageCoverage {
    language: string;
    translated: number;
    missing: string[];
}

export interface TranslationReport {
    total: number;
    languages: LanguageCoverage[];
    entries: Record<string, DialogueEntry>;
}

/** Formats one untranslated line as a Ren'Py translation block stub. */
export function formatTranslationStub(language: string, entry: DialogueEntry, displayPath: string = entry.path): string {
    const target = entry.stub ?? (entry.prefix ? `${entry.prefix} ""` : '""');
    const commented = entry.code
        .split("\n")
        .map((line) => `    # ${line}`)
        .join("\n");
    return `# ${displayPath}:${entry.line + 1}\ntranslate ${language} ${entry.id}:\n\n${commented}\n    ${target}`;
}

/** Formats multiple untranslated lines as Ren'Py translation block stubs. */
export function formatTranslationStubs(language: string, entries: DialogueEntry[], displayPath: (path: string) => string = (path) => path): string {
    if (entries.length === 0) return "";
    return `${entries.map((entry) => formatTranslationStub(language, entry, displayPath(entry.path))).join("\n\n")}\n`;
}
