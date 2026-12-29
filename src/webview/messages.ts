import type { StoryGraph } from "src/features/story-graph";

export interface ScriptPoint {
    file: string;
    line: number;
}

/** A graph, and the place in a script to show it for. */
export type GraphMessage =
    { type: "graph"; graph: StoryGraph; at: ScriptPoint | null; live: ScriptPoint | null } | { type: "live"; at: ScriptPoint | null };

export type PageMessage = { type: "ready" } | { type: "open"; file: string; line: number; newTab: boolean };
