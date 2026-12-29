import { CancellationToken, InlineValue, InlineValueContext, InlineValuesProvider, InlineValueVariableLookup, Range, TextDocument } from "vscode";

import type { InlineValueVariable } from "./server/requests";
import { requestInlineValues } from "./lsp-client";

export type InlineValuesFetcher = (uri: string, firstLine: number, lastLine: number, token?: CancellationToken) => Promise<InlineValueVariable[]>;

/**
 * Provides inline variable values in the editor while paused in the debugger.
 * Queries the language server for variable ranges in the visible viewport.
 */
export class RenpyInlineValuesProvider implements InlineValuesProvider {
    constructor(private readonly fetchVariables: InlineValuesFetcher = requestInlineValues) {}

    async provideInlineValues(
        document: TextDocument,
        viewPort: Range,
        context: InlineValueContext,
        token: CancellationToken
    ): Promise<InlineValue[]> {
        if (!context.stoppedLocation || token.isCancellationRequested) return [];

        const firstLine = viewPort.start.line;
        const lastLine = Math.min(viewPort.end.line, document.lineCount - 1);

        let variables: InlineValueVariable[];
        try {
            variables = await this.fetchVariables(document.uri.toString(), firstLine, lastLine, token);
        } catch {
            return [];
        }

        if (token.isCancellationRequested) return [];
        return variables.map(
            ({ name, start, end }) => new InlineValueVariableLookup(new Range(start.line, start.character, end.line, end.character), name)
        );
    }
}
