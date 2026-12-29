export interface TranslationMissingViewItem {
    id: string;
    path: string;
    displayPath: string;
    line: number;
    who: string | null;
    text: string;
}

export interface TranslationLanguageViewItem {
    language: string;
    translated: number;
    total: number;
    percentage: number;
    missing: TranslationMissingViewItem[];
}

export interface TranslationStateMessage {
    type: "state";
    total: number;
    languages: TranslationLanguageViewItem[];
    loading: boolean;
}

export type TranslationPageMessage =
    | { type: "ready" }
    | { type: "refresh" }
    | { type: "openLocation"; path: string; line: number }
    | { type: "copyStubs"; language: string; ids: string[] }
    | { type: "openStubs"; language: string; ids: string[] };
