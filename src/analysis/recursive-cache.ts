const MAX_PASSES = 8;
const MAX_DEPTH = 200;

/** Memoization cache supporting cyclic dependency resolution via fixed-point passes. */
export class RecursiveCache {
    private readonly settled = new Map<string, unknown>();
    // Results from the current pass and previous pass.
    private current = new Map<string, unknown>();
    private previous = new Map<string, unknown>();
    private readonly running = new Set<string>();
    // Provisional results returned while breaking a cycle.
    private readonly assumed = new Map<string, unknown>();

    private hitDepthLimit = false;

    /** `unknown` stands in for an answer still being computed. */
    get<T>(key: string, unknown: T, compute: () => T): T {
        if (this.settled.has(key)) return this.settled.get(key) as T;
        if (this.current.has(key)) return this.current.get(key) as T;
        if (this.running.size >= MAX_DEPTH) {
            this.hitDepthLimit = true;
            return (this.previous.has(key) ? this.previous.get(key) : unknown) as T;
        }
        if (this.running.has(key)) {
            const answer = this.previous.has(key) ? this.previous.get(key) : unknown;
            this.assumed.set(key, answer);
            return answer as T;
        }
        if (this.running.size > 0) return this.compute(key, compute);

        this.hitDepthLimit = false;
        try {
            let answer = this.compute(key, compute);
            for (let pass = 1; pass < MAX_PASSES && !this.hitDepthLimit && !this.isStable(); pass++) {
                this.previous = this.current;
                this.current = new Map();
                this.assumed.clear();
                answer = this.compute(key, compute);
            }
            if (!this.hitDepthLimit && this.isStable()) {
                this.current.forEach((value, name) => this.settled.set(name, value));
            }
            return answer;
        } finally {
            this.current = new Map();
            this.previous = new Map();
            this.assumed.clear();
            this.hitDepthLimit = false;
        }
    }

    private compute<T>(key: string, compute: () => T): T {
        this.running.add(key);
        let answer: T;
        try {
            answer = compute();
        } finally {
            this.running.delete(key);
        }
        this.current.set(key, answer);
        return answer;
    }

    private isStable(): boolean {
        for (const [key, answer] of this.assumed) {
            if (!sameValue(this.current.get(key), answer)) return false;
        }
        return true;
    }
}

function sameValue(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
    }
    if (a && b && typeof a === "object" && typeof b === "object") {
        const keysA = Object.keys(a);
        const keysB = Object.keys(b);
        if (keysA.length !== keysB.length) return false;
        return keysA.every(
            (key) =>
                Object.prototype.hasOwnProperty.call(b, key) && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
        );
    }
    return false;
}
