/** Custom LSP requests beyond the base protocol. */
export const requests = {
    symbols: "renpy/symbols",
    validate: "renpy/validate",
    translations: "renpy/translations",
    media: "renpy/media",
    mediaHover: "renpy/mediaHover",
    inlineValues: "renpy/inlineValues",
    labelAt: "renpy/labelAt",
    graph: "renpy/graph",
    engine: "renpy/engine",
} as const;

/** Custom LSP notifications sent by the extension client. */
export const notifications = {
    workspaceTrust: "renpy/workspaceTrust",
} as const;

export interface WorkspaceTrustParams {
    isTrusted: boolean;
}

/** Selects the project owning `uri`, or the first open project if null. */
export interface ProjectParams {
    uri: string | null;
}

export interface MediaHoverParams {
    uri: string;
    position: { line: number; character: number };
}

export interface InlineValuesParams {
    uri: string;
    firstLine: number;
    lastLine: number;
}

export interface LabelAtParams {
    uri: string;
    line: number;
}

interface ScriptError {
    path: string;
    line: number;
    message: string;
}

export interface ValidationReport {
    errors: ScriptError[];
    scripts: number;
}

export interface EngineReport {
    /** Detected version string, or null if unknown. */
    version: string | null;
}

export type { InlineValueVariable } from "src/features/inline-values";
export type { MediaReport } from "src/features/media";
export type { MediaHoverTarget } from "src/features/media-preview";
export type { ProjectSymbol } from "src/features/outline";
export type { StoryGraph } from "src/features/story-graph";
export type { TranslationReport } from "src/features/translations";
