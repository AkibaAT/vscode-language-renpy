import { CompletionItemKind, SymbolKind as ProtocolSymbolKind } from "vscode-languageserver/node";

import { SymbolKind } from "src/analysis/occurrence";
import { CompletionKind } from "src/features/completion";
import { OutlineKind } from "src/features/outline";

export const symbolKinds: Record<OutlineKind, ProtocolSymbolKind> = {
    label: ProtocolSymbolKind.Function,
    menu: ProtocolSymbolKind.Enum,
    screen: ProtocolSymbolKind.Class,
    image: ProtocolSymbolKind.Enum,
    style: ProtocolSymbolKind.Property,
    transform: ProtocolSymbolKind.Struct,
    character: ProtocolSymbolKind.Variable,
    variable: ProtocolSymbolKind.Variable,
    function: ProtocolSymbolKind.Function,
    class: ProtocolSymbolKind.Class,
    parameter: ProtocolSymbolKind.Variable,
    testcase: ProtocolSymbolKind.Module,
};

const names: Record<SymbolKind, CompletionItemKind> = {
    label: CompletionItemKind.Reference,
    screen: CompletionItemKind.Class,
    image: CompletionItemKind.Enum,
    style: CompletionItemKind.Property,
    transform: CompletionItemKind.Struct,
    character: CompletionItemKind.Value,
    variable: CompletionItemKind.Variable,
    function: CompletionItemKind.Function,
    class: CompletionItemKind.Class,
    parameter: CompletionItemKind.Variable,
};

export const completionKinds: Record<CompletionKind, CompletionItemKind> = {
    ...names,
    attribute: CompletionItemKind.EnumMember,
    file: CompletionItemKind.File,
    keyword: CompletionItemKind.Keyword,
    method: CompletionItemKind.Method,
    module: CompletionItemKind.Module,
    property: CompletionItemKind.Property,
    value: CompletionItemKind.Value,
};
