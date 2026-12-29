import { basename, Found, location, Project, Range, rangeOf, Script, textOf } from "src/analysis/project";
import { UserStatement } from "src/parser/ast";
import { Position } from "src/parser/document";
import { StatementSyntax } from "src/parser/statement-syntax";
import { walk } from "src/parser/walk";

import { characterName, documentationOf, headerOf, imageAttributes, layeredImages, nameOf } from "./declarations";
import { EngineEntry, engineEntry, toMarkdown } from "./engine-reference";

interface HoverText extends Range {
    markdown: string;
}

export function hover(project: Project, script: Script, position: Position): HoverText | null {
    const resolved = project.resolve(script.path, position);
    if (resolved.length === 0) return statementHover(project, script, position);

    const [{ found }] = resolved;
    const range = rangeOf(script, found.chunk.start, found.occurrence);
    const definitions = resolved.flatMap(({ key }) => (key.startsWith("image:") ? [] : project.lookup(key)));
    const entry = resolved.reduce<EngineEntry | undefined>(
        (acc, { key }) => acc ?? (key.startsWith("store:") ? engineEntry(nameOf(key)) : undefined),
        undefined
    );
    if (definitions.length > 0) {
        const userDoc = describe(definitions);
        const markdown = entry ? `${userDoc}\n\n---\n\n${describeEngineEntry(entry)}` : userDoc;
        return { ...range, markdown };
    }

    const image = resolved.find(({ key }) => key.startsWith("image:"));
    if (image) {
        const markdown = describeImage(project, script, position, nameOf(image.key));
        return markdown ? { ...range, markdown } : null;
    }

    if (entry) return { ...range, markdown: describeEngineEntry(entry) };

    const [assigned] = project.definition(script.path, position);
    if (!assigned) return null;
    const at = `${basename(assigned.path)}, line ${assigned.start.line + 1}`;
    return { ...range, markdown: `${code(textOf(found))}\nFirst assigned in ${at}` };
}

function describe(definitions: Found[]): string {
    const [first] = definitions;
    const header = headerOf(first);
    const speaker = first.occurrence.kind === "character" && characterName(first);
    const places = definitions.slice(0, 5).map((found) => {
        const { path, start } = location(found);
        return `${basename(path)}, line ${start.line + 1}`;
    });
    const parts = [code(header), speaker ? `Speaks as **${speaker}**` : "", documentationOf(first), `Defined in ${places.join(" and ")}`];
    return parts.filter(Boolean).join("\n\n");
}

function describeImage(project: Project, script: Script, position: Position, name: string): string | null {
    const places = project.definition(script.path, position);
    if (places.length === 0) return null;
    const [{ path, start }] = places;
    const lines = project.source(path)?.split("\n", start.line + 1);
    const line = lines?.[start.line].trim();
    const [tag] = name.split(" ");
    const attributes = layeredImages(project, tag).length > 0 ? [...imageAttributes(project, tag, [])] : [];
    const parts = [
        code(line ? line.replace(/:$/, "") : `image ${name}`),
        attributes.length > 0 ? `Attributes: ${attributes.map((attribute) => `\`${attribute}\``).join(", ")}` : "",
        line ? `Defined in ${basename(path)}, line ${start.line + 1}` : `Defined by the file ${basename(path)}`,
    ];
    return parts.filter(Boolean).join("\n\n");
}

export function describeEngineEntry({ name, kind, signature, documentation }: EngineEntry): string {
    const declaration =
        kind === "variable" || kind === "image" ? `${name} ${signature}` : `${kind === "class" ? "class" : "def"} ${name}${signature}`;
    return `${code(declaration.trim())}\n\n${toMarkdown(documentation)}`.trim();
}

// Hover markdown for a game-registered custom statement.
function statementHover(project: Project, script: Script, position: Position): HoverText | null {
    const { document } = script;
    const offset = document.offsetAt(position);
    const chunk = document.chunks[document.chunkIndexAt(offset)];
    if (!chunk) return null;
    const at = offset - chunk.start;
    let found: UserStatement | null = null;
    walk(chunk.statements, (node) => {
        if (node.kind === "user" && node.start <= at && at <= node.start + node.name.length) found = node;
    });
    if (!found) return null;
    const { name, start } = found as UserStatement;
    const syntax = project.registry.statement(name)?.syntax;
    if (!syntax) return null;
    return { ...rangeOf(script, chunk.start, { start, end: start + name.length }), markdown: describeSyntax(name, syntax) };
}

function describeSyntax(name: string, { summary, positional, keywords }: StatementSyntax): string {
    const argument = (entry: { name: string; type: string; documentation: string }) =>
        `- \`${entry.name}\`${entry.type ? ` (${entry.type})` : ""}${entry.documentation ? `: ${entry.documentation}` : ""}`;
    return [code([name, ...positional.map((entry) => entry.name)].join(" ")), summary, [...positional, ...keywords].map(argument).join("\n")]
        .filter(Boolean)
        .join("\n\n");
}

function code(text: string): string {
    return `\`\`\`renpy\n${text}\n\`\`\``;
}
