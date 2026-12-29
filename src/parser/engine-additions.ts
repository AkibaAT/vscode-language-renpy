import history from "./engine-history.json";
import { EngineVersion } from "./engine-version";
import { atlProperties } from "./grammar";

type ByRelease = Record<string, string[]>;

const STATE_PREFIX = /(?<=^|_)(?:selected_)?(?:(?:insensitive|hover|idle|activate)_)|(?<=^|_)selected_/;

/** First Ren'Py releases for syntax features shared by compatibility checks and completion. */
export const SYNTAX_SINCE = {
    screenLoopControl: "8.1.0",
    testsuite: "8.5.0",
    textureUniform: "8.6.0",
    atlInherit: "8.7.0",
} as const;

const atl = firstReleases(history.atlProperties);
const styles = firstReleases(history.styleProperties);
const displayables = firstReleases(history.displayables);
const properties = new Map(Object.entries(history.displayableProperties).map(([name, table]) => [name, firstReleases(table)]));
const tags = firstReleases(history.textTags);

/** Text tags introduced after the oldest supported Ren'Py release. */
export const addedTextTags: readonly string[] = [...tags.keys()];

/** The release that added a text tag, if known. */
export function textTagSince(name: string): string | undefined {
    return tags.get(name);
}

export function displayableSince(name: string): string | undefined {
    return displayables.get(name);
}

export function atlPropertySince(name: string): string | undefined {
    return atl.get(name) ?? (/^gl_texture_(?:wrap|scaling)_/.test(name) && !atlProperties.has(name) ? SYNTAX_SINCE.textureUniform : undefined);
}

export function stylePropertySince(name: string): string | undefined {
    return styles.get(name) ?? styles.get(name.replace(STATE_PREFIX, ""));
}

export function displayablePropertySince(displayable: string, name: string): string | undefined {
    const known = properties.get(displayable);
    const exact = known?.get(name);
    if (exact) return exact;
    // Only styles take state prefixes, whatever keyword shares their name.
    const style = name.replace(STATE_PREFIX, "");
    return style === name ? undefined : laterRelease(styles.get(style), known?.get(style));
}

function laterRelease(a: string | undefined, b: string | undefined): string | undefined {
    if (!a) return b;
    if (!b) return a;
    return EngineVersion.parse(a)?.isBefore(b) ? b : a;
}

function firstReleases(groups: Partial<ByRelease>): Map<string, string> {
    return new Map(Object.entries(groups).flatMap(([release, names]) => (names ?? []).map((name): [string, string] => [name, release])));
}
