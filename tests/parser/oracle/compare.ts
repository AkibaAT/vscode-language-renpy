/** Compares the parser with `dump_ast.py` output read from stdin. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

import { ScriptDocument } from "src/parser/document";
import { StatementRegistry } from "src/parser/statement-registry";
import { findEngineVersion } from "src/server/engine";

import { canonicalRows } from "./canonical";

interface ReferenceScript {
    path: string;
    root: string;
    statements: unknown[];
    errors: number[];
    messages: string[];
}

const SHOWN = 15;
const commonDirectory = path.resolve(process.argv[2], "renpy", "common");
const engine = findEngineVersion(commonDirectory, { targetVersion: "", executable: "" })!;
const registries = new Map<string, StatementRegistry>();

function scriptFiles(directory: string): string[] {
    return readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".rpy") || name.endsWith(".rpym") || name.endsWith("_ren.py"))
        .map((name) => path.join(directory, name));
}

function registryFor(root: string): StatementRegistry {
    let registry = registries.get(root);
    if (!registry) {
        registry = new StatementRegistry();
        for (const file of [...scriptFiles(commonDirectory), ...scriptFiles(root)]) registry.update(file, readFileSync(file, "utf8"));
        registries.set(root, registry);
    }
    return registry;
}

/** Returns the path and values of the first mismatch, or null if equal. */
function difference(expected: unknown, actual: unknown, at = ""): string | null {
    if (Array.isArray(expected) && Array.isArray(actual)) {
        const isCustom = expected[0] === "displayable" && expected[2] === null;
        for (let index = 0; index < Math.max(expected.length, actual.length); index++) {
            if (isCustom && index === 2) continue;
            const found = difference(expected[index], actual[index], `${at}/${index}`);
            if (found) return index > 1 && at.length < 200 ? found : `${found}\n      near ${JSON.stringify(expected).slice(0, 160)}`;
        }
        return null;
    }
    if (expected === actual) return null;
    return `${at}\n      expected ${JSON.stringify(expected)?.slice(0, 300)}\n      actual   ${JSON.stringify(actual)?.slice(0, 300)}`;
}

async function main(): Promise<void> {
    let scripts = 0;
    let statements = 0;
    let failures = 0;

    const fail = (script: ReferenceScript, message: string) => {
        failures++;
        if (failures <= SHOWN) console.log(`${path.relative(script.root, script.path)}: ${message}`);
    };

    for await (const line of createInterface({ input: process.stdin })) {
        const script = JSON.parse(line) as ReferenceScript;
        const isPython = script.path.endsWith("_ren.py");
        const document = new ScriptDocument(readFileSync(script.path, "utf8"), registryFor(script.root), isPython);
        scripts++;
        statements += script.statements.length;

        const issues = document.issues().map((issue) => ({ ...issue, line: document.positionAt(issue.start).line + 1 }));
        if (script.errors.length > 0) {
            if (issues.length === 0) {
                fail(script, `missed ${script.messages[0]}`);
                continue;
            }
            const reportedLines = new Set(issues.map((issue) => issue.line));
            const missed = script.errors.filter((errorLine) => !reportedLines.has(errorLine));
            if (missed.length > 0) {
                fail(script, `missed error(s) on line(s) ${missed.join(", ")} (reported ${[...reportedLines].join(", ")})`);
            }
            continue;
        }
        if (issues.length > 0) {
            fail(script, `${issues.length} false issues, first at line ${issues[0].line}: ${issues[0].message}`);
            continue;
        }
        const found = difference(script.statements, canonicalRows(document, engine));
        if (found) fail(script, found);
    }

    console.log(`${scripts} scripts, ${statements} outermost statements, ${failures} differing scripts`);
    if (scripts === 0 || failures > 0) process.exitCode = 1;
}

void main();
