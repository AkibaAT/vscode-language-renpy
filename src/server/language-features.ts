import {
    CallHierarchyItem,
    CodeAction,
    CodeActionKind,
    CodeActionParams,
    CodeLens,
    CompletionItem,
    CompletionParams,
    Connection,
    Diagnostic,
    DocumentHighlight,
    DocumentHighlightKind,
    DocumentLink,
    DocumentSymbol,
    FoldingRange,
    FoldingRangeKind,
    InlayHint,
    InlayHintKind,
    InsertTextFormat,
    MarkupKind,
    ParameterInformation,
    Range,
    ResponseError,
    SelectionRange,
    SemanticTokens,
    SemanticTokensDelta,
    ServerCapabilities,
    SymbolInformation,
    SymbolKind,
    TextDocumentIdentifier,
    TextEdit,
} from "vscode-languageserver/node";

import { Edit, Location, location, Problem, Project, Script } from "src/analysis/project";
import { CallNode, callNodeAt, incomingCalls, outgoingCalls } from "src/features/calls";
import { CodeFix, fixesFor } from "src/features/code-actions";
import { referenceLenses, speakerHints } from "src/features/code-lens";
import { colorPresentations, documentColors } from "src/features/colors";
import { complete, CompletionOptions } from "src/features/completion";
import { engineEntry } from "src/features/engine-reference";
import { describeEngineEntry, hover } from "src/features/hover";
import { inlineValueVariables } from "src/features/inline-values";
import { auditMedia, fileLinks } from "src/features/media";
import { mediaHoverAt } from "src/features/media-preview";
import { labelAtLine, matchesQuery, outline, OutlineEntry, projectSymbols } from "src/features/outline";
import { semanticTokens, tokenModifiers, tokenTypes } from "src/features/semantic-tokens";
import { signature } from "src/features/signature";
import { storyGraph } from "src/features/story-graph";
import { folds, selectionRanges } from "src/features/structure";
import { translationCoverage } from "src/features/translations";

import { completionKinds, symbolKinds } from "./protocol";
import { EngineReport, InlineValuesParams, LabelAtParams, MediaHoverParams, ProjectParams, requests, ValidationReport } from "./requests";

/** Host interface supplied by the language server to feature handlers. */
interface FeatureHost {
    /** Serializes a request behind pending document updates. */
    answer<Result>(
        document: TextDocumentIdentifier,
        respond: (project: Project, script: Script) => Result | Promise<Result>
    ): Promise<Result | ResponseError<void> | null>;
    /** Returns current completion preferences. */
    completionOptions(): CompletionOptions;
    /** Returns deterministic static diagnostics for a script path. */
    problems(file: string): Promise<Problem[]>;
    /** Returns all projects after pending updates complete. */
    projects(): Promise<Project[]>;
    uri(path: string): string;
    location(place: Location): { uri: string; range: Range };
    pathOf(uri: string): string | null;
    onClose(listener: (uri: string) => void): void;
}

const MAX_SYMBOLS = 500;

export const featureCapabilities: ServerCapabilities = {
    completionProvider: { triggerCharacters: [".", " ", '"', "'", "[", "{", ":", "(", "=", "@"], resolveProvider: true },
    hoverProvider: true,
    signatureHelpProvider: { triggerCharacters: ["(", ",", "=", " "], retriggerCharacters: [")"] },
    documentSymbolProvider: true,
    workspaceSymbolProvider: true,
    documentHighlightProvider: true,
    linkedEditingRangeProvider: true,
    typeDefinitionProvider: true,
    documentLinkProvider: {},
    colorProvider: true,
    foldingRangeProvider: true,
    selectionRangeProvider: true,
    codeLensProvider: {},
    inlayHintProvider: true,
    callHierarchyProvider: true,
    codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
    semanticTokensProvider: {
        legend: { tokenTypes: [...tokenTypes], tokenModifiers: [...tokenModifiers] },
        full: { delta: true },
        range: true,
    },
};

export function registerFeatures(connection: Connection, host: FeatureHost): void {
    registerWritingFeatures(connection, host);
    registerReadingFeatures(connection, host);
    registerNavigation(connection, host);
    registerProjectRequests(connection, host);
}

function registerWritingFeatures(connection: Connection, host: FeatureHost): void {
    connection.onCompletion(({ textDocument, position, context }: CompletionParams) =>
        host.answer(textDocument, (project, script) => {
            const list = complete(project, script, position, host.completionOptions());
            if (!list) return null;
            // Do not open huge identifier lists when the user only typed a space.
            if (context?.triggerCharacter === " " && list.items.length > 400) return null;
            const range = { start: script.document.positionAt(list.start), end: position };
            return list.items.map(({ label, kind, detail, engineName, rank }): CompletionItem => {
                return {
                    label,
                    kind: completionKinds[kind],
                    ...(detail && { detail }),
                    ...(engineName && { data: engineName }),
                    sortText: `${rank ?? 1}${label}`,
                    insertTextFormat: InsertTextFormat.PlainText,
                    textEdit: { range, newText: label },
                };
            });
        })
    );

    connection.onCompletionResolve((item) => {
        const entry = typeof item.data === "string" ? engineEntry(item.data) : undefined;
        return entry ? { ...item, documentation: { kind: MarkupKind.Markdown, value: describeEngineEntry(entry) } } : item;
    });

    connection.onSignatureHelp(({ textDocument, position }) =>
        host.answer(textDocument, (project, script) => {
            const found = signature(project, script, position);
            if (!found) return null;
            const markdown = (value: string) => ({ kind: MarkupKind.Markdown, value });
            const parameters = found.parameters.map(({ start, end, documentation }): ParameterInformation => {
                return { label: [start, end], ...(documentation && { documentation: markdown(documentation) }) };
            });
            const information = { label: found.label, parameters, ...(found.documentation && { documentation: markdown(found.documentation) }) };
            return { signatures: [information], activeSignature: 0, activeParameter: found.active ?? parameters.length };
        })
    );

    connection.onCodeAction(({ textDocument, context }: CodeActionParams) =>
        host.answer(textDocument, (_project, script) => {
            const action = (fix: CodeFix, diagnostic: Diagnostic): CodeAction => ({
                title: fix.title,
                kind: CodeActionKind.QuickFix,
                edit: { changes: { [textDocument.uri]: fix.edits.map(toTextEdit) } },
                diagnostics: [diagnostic],
            });
            return context.diagnostics
                .filter(({ source }) => source === "renpy")
                .flatMap((diagnostic) => {
                    const code = diagnostic.code;
                    if (code !== "undefined-label" && code !== "undefined-screen") return [];
                    return fixesFor(script, code, diagnostic.range).map((fix) => action(fix, diagnostic));
                });
        })
    );

    connection.languages.onLinkedEditingRange(({ textDocument, position }) =>
        host.answer(textDocument, (project, script) => {
            const isLabel = project.resolve(script.path, position).some(({ found }) => found.occurrence.kind === "label");
            if (!isLabel) return null;
            try {
                project.renameTarget(script.path, position);
            } catch {
                return null;
            }
            const places = project.references(script.path, position, true);
            // Linked edits cannot reach other scripts or rewrite translate block identifiers.
            if (places.length < 2 || places.some(({ path }) => path !== script.path)) return null;
            const hasTranslations = [...project.allScripts].some((other) =>
                other.document.chunks.some((chunk) => project.indexOf(other, chunk).translations.length > 0)
            );
            if (hasTranslations) return null;
            return { ranges: places.map(({ start, end }) => ({ start, end })) };
        })
    );
}

function registerReadingFeatures(connection: Connection, host: FeatureHost): void {
    const sent = new Map<string, { id: string; data: number[] }>();
    host.onClose((uri) => sent.delete(uri));
    let nextId = 0;
    const remember = (uri: string, data: number[]): string => {
        const id = String(++nextId);
        sent.set(uri, { id, data });
        return id;
    };

    connection.onDocumentColor(async ({ textDocument }) => {
        const result = await host.answer(textDocument, (_project, script) =>
            documentColors(script).map(({ start, end, color }) => ({ range: { start, end }, color }))
        );
        return Array.isArray(result) ? result : [];
    });

    connection.onColorPresentation(async ({ textDocument, range, color }) => {
        const result = await host.answer(textDocument, (_project, script) =>
            colorPresentations(script, range, color).map(({ label, range: editRange, text }) => ({
                label,
                textEdit: { range: editRange, newText: text },
            }))
        );
        return Array.isArray(result) ? result : [];
    });

    connection.onHover(({ textDocument, position }) =>
        host.answer(textDocument, (project, script) => {
            const found = hover(project, script, position);
            if (!found) return null;
            const { start, end, markdown } = found;
            return { range: { start, end }, contents: { kind: MarkupKind.Markdown, value: markdown } };
        })
    );

    connection.languages.semanticTokens.on(async ({ textDocument }): Promise<SemanticTokens> => {
        const result = await host.answer(textDocument, (project, script) => semanticTokens(project, script));
        if (!Array.isArray(result)) return { data: [] };
        return { resultId: remember(textDocument.uri, result), data: result };
    });
    connection.languages.semanticTokens.onDelta(async ({ textDocument, previousResultId }): Promise<SemanticTokens | SemanticTokensDelta> => {
        const result = await host.answer(textDocument, (project, script) => semanticTokens(project, script));
        if (!Array.isArray(result)) return { data: [] };
        const previous = sent.get(textDocument.uri);
        const resultId = remember(textDocument.uri, result);
        return previous?.id === previousResultId ? { resultId, edits: tokenEdits(previous.data, result) } : { resultId, data: result };
    });
    connection.languages.semanticTokens.onRange(async ({ textDocument, range }): Promise<SemanticTokens> => {
        const result = await host.answer(textDocument, (project, script) => semanticTokens(project, script, range.start.line, range.end.line));
        return { data: Array.isArray(result) ? result : [] };
    });

    connection.onFoldingRanges(({ textDocument }) =>
        host.answer(textDocument, (_project, script) =>
            folds(script).map(({ startLine, endLine, kind }): FoldingRange => {
                const protocolKind = kind === "comment" ? FoldingRangeKind.Comment : FoldingRangeKind.Region;
                return { startLine, endLine, ...(kind && { kind: protocolKind }) };
            })
        )
    );

    connection.onSelectionRanges(({ textDocument, positions }) =>
        host.answer(textDocument, (_project, script) =>
            positions.map((position) =>
                selectionRanges(script, position).reduceRight<SelectionRange | undefined>(
                    (parent, range) => (parent ? { range, parent } : { range }),
                    undefined
                )!
            )
        )
    );

    connection.onCodeLens(({ textDocument }) =>
        host.answer(textDocument, (project, script) =>
            referenceLenses(project, script).flatMap(({ start, end, references, label }): CodeLens[] => {
                const range = { start, end };
                const title = references.length === 1 ? "1 reference" : `${references.length} references`;
                const locations = references.map((place) => host.location(place));
                const count = { range, command: { title, command: "renpy.showReferences", arguments: [textDocument.uri, start, locations] } };
                if (!label) return [count];
                const place = [label, textDocument.uri, start.line + 1];
                return [count, { range, command: { title: "$(play) Run from here", command: "renpy.debug.runFromLabel", arguments: place } }];
            })
        )
    );

    connection.languages.inlayHint.on(({ textDocument, range }) =>
        host.answer(textDocument, (project, script) =>
            speakerHints(project, script, range.start.line, range.end.line).map(({ line, character, name }): InlayHint => {
                return { position: { line, character }, label: name, kind: InlayHintKind.Type, paddingLeft: true };
            })
        )
    );

    connection.onDocumentHighlight(({ textDocument, position }) =>
        host.answer(textDocument, (project, script) =>
            project.highlights(script.path, position).map(({ start, end, isWrite }): DocumentHighlight => {
                return { range: { start, end }, kind: isWrite ? DocumentHighlightKind.Write : DocumentHighlightKind.Read };
            })
        )
    );
}

function registerNavigation(connection: Connection, host: FeatureHost): void {
    connection.onDocumentSymbol(({ textDocument }) =>
        host.answer(textDocument, (project, script) => {
            const convert = ({ name, kind, start, end, selection, children }: OutlineEntry): DocumentSymbol => ({
                name,
                kind: symbolKinds[kind],
                detail: kind,
                range: { start, end },
                selectionRange: selection,
                children: children.map(convert),
            });
            return outline(project, script).map(convert);
        })
    );

    connection.onWorkspaceSymbol(async ({ query }) => {
        const symbols = (await host.projects())
            .filter((project) => !project.isEngine)
            .flatMap(projectSymbols)
            .filter(({ name }) => matchesQuery(name, query));
        return symbols.slice(0, MAX_SYMBOLS).map((symbol): SymbolInformation => ({
            name: symbol.name,
            kind: symbolKinds[symbol.kind],
            containerName: symbol.kind,
            location: host.location(symbol),
        }));
    });

    connection.onTypeDefinition(({ textDocument, position }) =>
        host.answer(textDocument, (project, script) => {
            const paths = [...new Set(project.resolve(script.path, position).flatMap(({ key }) => project.classesOf(key).map(({ path }) => path)))];
            const seen = new Set<string>();
            return paths
                .flatMap((path) => project.classDefinitions(path))
                .map((found) => host.location(location(found)))
                .filter((loc) => {
                    const key = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}:${loc.range.end.line}:${loc.range.end.character}`;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                });
        })
    );

    connection.onDocumentLinks(({ textDocument }) =>
        host.answer(textDocument, (project, script) =>
            fileLinks(project, script).map(({ start, end, path, name }): DocumentLink => {
                return { range: { start, end }, target: host.uri(path), tooltip: name };
            })
        )
    );

    const callItem = (node: CallNode): CallHierarchyItem => ({
        name: node.name,
        kind: node.kind === "label" ? SymbolKind.Function : SymbolKind.Class,
        detail: node.kind,
        uri: host.uri(node.path),
        range: { start: node.start, end: node.end },
        selectionRange: { start: node.start, end: node.end },
        data: node.key,
    });
    connection.languages.callHierarchy.onPrepare(({ textDocument, position }) =>
        host.answer(textDocument, (project, script) => {
            const node = callNodeAt(project, script, position);
            return node && [callItem(node)];
        })
    );
    connection.languages.callHierarchy.onIncomingCalls(({ item }) =>
        host.answer(item, (project) =>
            typeof item.data === "string"
                ? incomingCalls(project, item.data).map(({ node, ranges }) => ({ from: callItem(node), fromRanges: ranges }))
                : []
        )
    );
    connection.languages.callHierarchy.onOutgoingCalls(({ item }) =>
        host.answer(item, (project) =>
            typeof item.data === "string"
                ? outgoingCalls(project, item.data).map(({ node, ranges }) => ({ to: callItem(node), fromRanges: ranges }))
                : []
        )
    );
}

function registerProjectRequests(connection: Connection, host: FeatureHost): void {
    let lastProjectUri: string | null = null;
    const on = <Result>(method: string, respond: (project: Project) => Result) =>
        connection.onRequest(method, async ({ uri }: ProjectParams) => {
            const projects = await host.projects();
            const findByUri = (target: string | null) => {
                const filePath = target === null ? null : host.pathOf(target);
                return filePath === null ? undefined : projects.find((entry) => entry.script(filePath));
            };
            const matched = findByUri(uri);
            if (matched && uri !== null) lastProjectUri = uri;
            const project = matched ?? findByUri(lastProjectUri) ?? projects.find((entry) => !entry.isEngine) ?? projects[0];
            return project ? respond(project) : null;
        });

    on(requests.symbols, projectSymbols);
    on(requests.translations, translationCoverage);
    on(requests.media, auditMedia);
    on(requests.engine, ({ engineVersion }): EngineReport => ({ version: engineVersion?.toString() ?? null }));
    on(requests.validate, async (project): Promise<ValidationReport> => {
        const errors: ValidationReport["errors"] = [];
        for (const path of project.paths) {
            for (const { severity, start, message } of await host.problems(path)) {
                if (severity === "error") errors.push({ path, line: start.line, message });
            }
        }
        return { errors, scripts: project.paths.length };
    });
    on(requests.graph, storyGraph);
    connection.onRequest(requests.mediaHover, ({ uri, position }: MediaHoverParams) =>
        host.answer({ uri }, (project, script) => mediaHoverAt(project, script, position))
    );
    connection.onRequest(requests.inlineValues, ({ uri, firstLine, lastLine }: InlineValuesParams) =>
        host.answer({ uri }, (project, script) => inlineValueVariables(project, script, firstLine, lastLine))
    );
    connection.onRequest(requests.labelAt, ({ uri, line }: LabelAtParams) => host.answer({ uri }, (_project, script) => labelAtLine(script, line)));
}

function toTextEdit({ start, end, text }: Edit): TextEdit {
    return { range: { start, end }, newText: text };
}

// Computes the minimal delta between two encoded semantic token arrays.
function tokenEdits(before: number[], after: number[]): SemanticTokensDelta["edits"] {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let same = 0;
    const limit = Math.min(before.length, after.length) - start;
    while (same < limit && before[before.length - 1 - same] === after[after.length - 1 - same]) same++;
    const deleteCount = before.length - start - same;
    const data = after.slice(start, after.length - same);
    return deleteCount > 0 || data.length > 0 ? [{ start, deleteCount, data }] : [];
}
