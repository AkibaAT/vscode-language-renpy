const RELEASE = /^\s*(\d+)\.(\d+)(?:\.(\d+))?/;
// Ren'Py 7.5 to 7.8 match 8.0 to 8.3.
const MINOR_OFFSET = 5;
const LAST_SHARED_MINOR = 3;

/** Parsed Ren'Py version number (for example `8.2.3`). */
export class EngineVersion {
    private constructor(
        readonly major: number,
        readonly minor: number,
        readonly patch: number
    ) {}

    static parse(text: string): EngineVersion | null {
        const match = RELEASE.exec(text);
        return match && new EngineVersion(Number(match[1]), Number(match[2]), Number(match[3] ?? 0));
    }

    /** True if this version is earlier than `release`. */
    isBefore(release: string): boolean {
        const other = EngineVersion.parse(release);
        return other !== null && this.order < other.order;
    }

    /** Parses a version tuple literal such as `(8, 2, 3)`. */
    static parseTuple(text: string): EngineVersion | null {
        return EngineVersion.parse(text.replace(/[\s()]/g, "").replaceAll(",", "."));
    }

    /** Converts an 8.x version string to the matching version on this major line. */
    upgradeTo(release: string): string {
        const other = EngineVersion.parse(release);
        if (!other || this.major >= 8 || other.major !== 8 || other.minor > LAST_SHARED_MINOR) return release;
        return `7.${other.minor + MINOR_OFFSET}.${other.patch}`;
    }

    toString(): string {
        return `${this.major}.${this.minor}.${this.patch}`;
    }

    private get order(): number {
        const isTwin = this.major === 7 && this.minor >= MINOR_OFFSET && this.minor <= MINOR_OFFSET + LAST_SHARED_MINOR;
        const [major, minor] = isTwin ? [8, this.minor - MINOR_OFFSET] : [this.major, this.minor];
        return (major * 1000 + minor) * 1000 + this.patch;
    }
}
