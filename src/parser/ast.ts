/** Offsets are UTF-16 units relative to the enclosing chunk. */
export interface Span {
    start: number;
    end: number;
}

export type IssueCode = "lexical" | "indentation" | "syntax" | "unknown-statement" | "unknown-property" | "empty-atl";

export interface Issue extends Span {
    message: string;
    code: IssueCode;
    /** Diagnostic emitted during logical-line scanning rather than parsing. */
    scanned?: boolean;
}

export interface Name extends Span {
    text: string;
}

/** Unparsed Python expression span. */
export type Expression = Span;

export interface StringLiteral extends Span {
    raw: boolean;
    triple: boolean;
}

export interface Argument {
    star: "" | "*" | "**";
    name: Name | null;
    value: Expression;
}

export interface Arguments extends Span {
    items: Argument[];
}

export interface Parameter {
    star: "" | "*" | "**";
    name: Name;
    default: Expression | null;
}

export interface Parameters extends Span {
    items: Parameter[];
}

export interface ImageSpecifier extends Span {
    name: Name[];
    /** Present for `expression ...` clauses or trailing expressions. */
    expression: Expression | null;
    tag: Name | null;
    at: Expression[];
    layer: Name | null;
    zorder: Expression | null;
    behind: Name[];
}

interface Base<Kind extends string> extends Span {
    kind: Kind;
}

export interface ErrorStatement extends Base<"error"> {
    block: Statement[];
}

export interface LabelStatement extends Base<"label"> {
    name: Name | null;
    /** Full name, including the global part of a local label. */
    fullName: string | null;
    parameters: Parameters | null;
    hide: boolean;
    block: Statement[];
}

export interface JumpStatement extends Base<"jump"> {
    target: Name | null;
    fullName: string | null;
    expression: Expression | null;
}

export interface CallStatement extends Base<"call"> {
    target: Name | null;
    fullName: string | null;
    expression: Expression | null;
    arguments: Arguments | null;
    from: Name | null;
}

export interface ReturnStatement extends Base<"return"> {
    value: Expression | null;
}

export type PassStatement = Base<"pass">;

export interface ConditionalBranch extends Span {
    /** Null for `else`. */
    condition: Expression | null;
    block: Statement[];
}

export interface IfStatement extends Base<"if"> {
    /** True for load-time `IF` blocks. */
    compileTime: boolean;
    branches: ConditionalBranch[];
}

export interface WhileStatement extends Base<"while"> {
    condition: Expression | null;
    block: Statement[];
}

export interface MenuItem extends Span {
    label: StringLiteral;
    arguments: Arguments | null;
    condition: Expression | null;
    /** Null for a caption. */
    block: Statement[] | null;
}

export interface MenuStatement extends Base<"menu"> {
    name: Name | null;
    fullName: string | null;
    arguments: Arguments | null;
    set: Expression | null;
    with: Expression | null;
    say: SayStatement | null;
    items: MenuItem[];
}

export interface ImageCommand extends Base<"scene" | "show" | "hide"> {
    image: ImageSpecifier | null;
    layer: Name | null;
    with: Expression | null;
    atl: AtlBlock | null;
}

export interface LayerStatement extends Base<"show layer" | "camera"> {
    layer: Name | null;
    at: Expression[];
    atl: AtlBlock | null;
}

export interface WithStatement extends Base<"with"> {
    value: Expression | null;
}

export interface ImageStatement extends Base<"image"> {
    name: Name[];
    value: Expression | null;
    atl: AtlBlock | null;
}

export interface DefineStatement extends Base<"define" | "default"> {
    priority: Name | null;
    /** Store names followed by the variable name. */
    path: Name[];
    index: Expression | null;
    operator: string;
    value: Expression | null;
}

export interface TransformStatement extends Base<"transform"> {
    priority: Name | null;
    path: Name[];
    parameters: Parameters | null;
    atl: AtlBlock | null;
}

export interface PythonStatement extends Base<"python"> {
    oneLine: boolean;
    early: boolean;
    hide: boolean;
    store: Name | null;
    code: Expression | null;
}

export interface InitStatement extends Base<"init"> {
    priority: Name | null;
    block: Statement[];
}

export interface StyleProperty {
    name: Name;
    value: Expression | null;
}

export interface StyleStatement extends Base<"style"> {
    name: Name | null;
    parent: Name | null;
    clear: boolean;
    take: Name | null;
    variant: Expression | null;
    deleted: Name[];
    properties: StyleProperty[];
}

export interface TranslateStatement extends Base<"translate"> {
    language: Name | null;
    /** Null for `translate LANGUAGE python` and `style`. */
    identifier: Name | null;
    block: Statement[];
}

export interface TranslatedString {
    old: Expression;
    new: Expression | null;
}

export interface TranslateStringsStatement extends Base<"translate strings"> {
    language: Name | null;
    strings: TranslatedString[];
}

export interface SayStatement extends Base<"say"> {
    who: Expression | null;
    attributes: Name[];
    temporaryAttributes: Name[];
    what: StringLiteral;
    arguments: Arguments | null;
    with: Expression | null;
    identifier: Name | null;
    /** False for `nointeract` say statements. */
    interact: boolean;
}

export interface ScreenStatement extends Base<"screen"> {
    name: Name | null;
    parameters: Parameters | null;
    tag: Name | null;
    docstring: Expression | null;
    contents: ScreenContents;
}

/** A statement registered by the engine or the game. */
export interface UserStatement extends Base<"user"> {
    name: string;
    /** Remaining source after the statement keyword. */
    rest: Expression;
    /** Set for `show screen`, `call screen` and `hide screen`. */
    screen: ScreenReference | null;
    block: Statement[];
    atl: AtlBlock | null;
    /** Raw indented block parsed by the custom statement itself. */
    rawBlock: Span | null;
}

export interface ScreenReference {
    name: Name | null;
    expression: Expression | null;
    arguments: Arguments | null;
    tag: Name | null;
    layer: Name | null;
    zorder: Expression | null;
    with: Expression | null;
}

export interface TestStatement extends Base<"testcase" | "testsuite"> {
    name: Name | null;
    rawBlock: Span | null;
}

/** `rpy monologue`, `rpy python` and `init offset`. */
export interface DirectiveStatement extends Base<"directive"> {
    name: string;
    value: Expression | null;
}

export type Statement =
    | CallStatement
    | DefineStatement
    | DirectiveStatement
    | ErrorStatement
    | IfStatement
    | ImageCommand
    | ImageStatement
    | InitStatement
    | JumpStatement
    | LabelStatement
    | LayerStatement
    | MenuStatement
    | PassStatement
    | PythonStatement
    | ReturnStatement
    | SayStatement
    | ScreenStatement
    | StyleStatement
    | TestStatement
    | TransformStatement
    | TranslateStatement
    | TranslateStringsStatement
    | UserStatement
    | WhileStatement
    | WithStatement;

export interface AtlBlock extends Span {
    animation: boolean;
    statements: AtlStatement[];
}

export interface AtlProperty {
    name: Name;
    value: Expression;
    knots: Expression[];
}

export interface AtlMotion extends Base<"motion"> {
    warper: Name | null;
    warpFunction: Expression | null;
    duration: Expression | null;
    properties: AtlProperty[];
    expressions: { value: Expression; with: Expression | null }[];
    revolution: Name | null;
    circles: Expression | null;
}

export interface AtlOn extends Base<"on"> {
    events: Name[];
    block: AtlBlock;
}

export interface AtlBlockStatement extends Base<"block" | "contains" | "parallel" | "choice"> {
    /** Weight expression for `choice` or displayable expression for `contains`. */
    expression: Expression | null;
    block: AtlBlock | null;
}

export interface AtlSimpleStatement extends Base<"repeat" | "time" | "function" | "event" | "pass"> {
    value: Expression | null;
}

export interface AtlInherit extends Base<"inherit"> {
    properties: Name[];
}

export type AtlStatement = AtlBlockStatement | AtlInherit | AtlMotion | AtlOn | AtlSimpleStatement;

export interface ScreenKeyword {
    name: Name;
    value: Expression;
}

export interface ScreenContents {
    keywords: ScreenKeyword[];
    children: ScreenNode[];
    atl: AtlBlock | null;
    /** True when the `at transform:` block appeared on the displayable's header line. */
    atlOnHeader?: boolean;
    /** From an `as` clause. */
    variable: Name | null;
}

export interface ScreenDisplayable extends Base<"displayable">, ScreenContents {
    name: Name;
    positional: Expression[];
}

export interface ScreenBranch extends Span {
    condition: Expression | null;
    contents: ScreenContents;
}

export interface ScreenIf extends Base<"if" | "showif"> {
    branches: ScreenBranch[];
}

export interface ScreenFor extends Base<"for"> {
    target: Expression | null;
    index: Expression | null;
    iterable: Expression | null;
    contents: ScreenContents;
}

export interface ScreenPython extends Base<"python"> {
    oneLine: boolean;
    code: Expression | null;
}

export interface ScreenDefault extends Base<"default"> {
    name: Name | null;
    value: Expression | null;
}

export interface ScreenUse extends Base<"use"> {
    target: Name | null;
    expression: Expression | null;
    arguments: Arguments | null;
    id: Expression | null;
    variable: Name | null;
    contents: ScreenContents | null;
}

export type ScreenSimple = Base<"transclude" | "break" | "continue" | "pass">;

export type ScreenNode = ScreenDefault | ScreenDisplayable | ScreenFor | ScreenIf | ScreenPython | ScreenSimple | ScreenUse;
