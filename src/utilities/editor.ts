import { Position, Range, Selection, TextEditorRevealType, Uri, ViewColumn, window, workspace } from "vscode";

export interface OpenFileAtLineOptions {
    column?: ViewColumn;
    preview?: boolean;
}

/** Opens a document and centers the cursor at a 0-indexed line. */
export async function openFileAtLine(uri: Uri, line: number, options: OpenFileAtLineOptions = {}): Promise<void> {
    const doc = await workspace.openTextDocument(uri);
    const editor = await window.showTextDocument(doc, {
        viewColumn: options.column ?? ViewColumn.Active,
        preview: options.preview ?? false,
    });
    const position = new Position(Math.max(0, line), 0);
    editor.selection = new Selection(position, position);
    editor.revealRange(new Range(position, position), TextEditorRevealType.InCenter);
}
