import reference from "src/renpy.json";

export interface EngineEntry {
    name: string;
    kind: "class" | "function" | "variable" | "image";
    /** True if the callable returns a screen action. */
    isAction: boolean;
    /** Parameters in brackets, or `= VALUE`. */
    signature: string;
    documentation: string;
}

type Row = string[];

const entries = new Map<string, EngineEntry>();
for (const section of Object.values(reference as unknown as Record<string, Record<string, Row>>)) {
    for (const [name, [, kind, signature, , category, documentation]] of Object.entries(section)) {
        entries.set(name, {
            name,
            kind: kind === "var" ? "variable" : (kind as EngineEntry["kind"]),
            isAction: category === "Action",
            signature,
            documentation,
        });
    }
}

const members = new Map<string, EngineEntry[]>();
for (const entry of entries.values()) {
    const dot = entry.name.lastIndexOf(".");
    const parent = entry.name.slice(0, Math.max(0, dot));
    const list = members.get(parent);
    if (list) list.push(entry);
    else members.set(parent, [entry]);
}

const DIRECTIONS = ["right", "left", "up", "down"];
const EDGES = ["right", "left", "top", "bottom"];

export const engineTransforms = "center default left offscreenleft offscreenright reset right top topleft topright truecenter".split(" ");

export const engineTransitions = [
    ..."blinds dissolve ease fade hpunch irisin irisout move pixellate squares vpunch zoomin zoominout zoomout".split(" "),
    ...["push", "slide", "slideaway", "wipe"].flatMap((name) => DIRECTIONS.map((direction) => name + direction)),
    ...["easein", "easeout", "movein", "moveout"].flatMap((name) => EDGES.map((edge) => name + edge)),
    ..."AlphaDissolve ComposeTransition CropMove Dissolve Fade ImageDissolve MoveTransition MultipleTransition Pause Pixellate PushMove".split(" "),
];

export function engineEntry(name: string): EngineEntry | undefined {
    return entries.get(name);
}

/** Members of an engine store or module; `""` is the main store. */
export function engineMembers(parent: string): readonly EngineEntry[] {
    return members.get(parent) ?? [];
}

/** Modules directly inside a module. */
export function engineModules(parent: string): string[] {
    const prefix = parent ? `${parent}.` : "";
    const names = [...members.keys()].filter((name) => name.startsWith(prefix) && name !== parent);
    return [...new Set(names.map((name) => name.slice(prefix.length).split(".")[0]))].filter(Boolean);
}

const BOOL_VALUES = ["True", "False"];
const NONE_ONLY = ["None"];
const UNIT_STEPS = ["0.0", "0.5", "1.0"];
const DURATION_STEPS = ["0.5", "1.0", "1.5", "2.0"];
const ADJUST_SPACING = ["True", "False", '"horizontal"', '"vertical"'];
const UNSCROLLABLE = ["None", '"insensitive"', '"hide"'];
const GUI_FONTS = ["gui.text_font", "gui.name_text_font", "gui.interface_text_font"];

const PROPERTY_VALUES = new Map<string, readonly string[]>([
    ...[
        "xfill",
        "yfill",
        "xfit",
        "yfit",
        "antialias",
        "bold",
        "italic",
        "justify",
        "newline_indent",
        "slow_abortable",
        "strikethrough",
        "underline",
        "vertical",
        "text_antialias",
        "text_bold",
        "text_italic",
        "text_justify",
        "text_newline_indent",
        "text_slow_abortable",
        "text_strikethrough",
        "text_underline",
        "text_vertical",
        "modal",
        "keyboard_focus",
        "key_events",
        "bar_vertical",
        "bar_invert",
        "bar_resizing",
        "box_reverse",
        "box_wrap",
        "order_reverse",
        "repeat",
        "subpixel",
        "gl_depth",
        "zzoom",
    ].map((name): [string, readonly string[]] => [name, BOOL_VALUES]),
    ...[
        "idle",
        "hover",
        "selected",
        "insensitive",
        "selected_idle",
        "selected_hover",
        "selected_insensitive",
        "background",
        "idle_background",
        "hover_background",
        "selected_background",
        "insensitive_background",
        "selected_idle_background",
        "selected_hover_background",
        "selected_insensitive_background",
        "foreground",
        "idle_foreground",
        "hover_foreground",
        "selected_foreground",
        "insensitive_foreground",
        "selected_idle_foreground",
        "selected_hover_foreground",
        "selected_insensitive_foreground",
        "alt",
    ].map((name): [string, readonly string[]] => [name, NONE_ONLY]),
    ["focus_mask", ["None", "True"]],
    ["fadein", DURATION_STEPS],
    ["fadeout", DURATION_STEPS],
    ["volume", ["0.5", "0.75", "1.0"]],
    ["fit", ["None", '"contain"', '"cover"', '"fill"', '"scale-down"', '"scale-up"']],
    ["fit_first", ["True", '"width"', '"height"']],
    ["mipmap", ["True", "False", "None"]],
    ["adjust_spacing", ADJUST_SPACING],
    ["text_adjust_spacing", ADJUST_SPACING],
    ["text_align", UNIT_STEPS],
    ["xanchor", UNIT_STEPS],
    ["yanchor", UNIT_STEPS],
    ["xalign", UNIT_STEPS],
    ["yalign", UNIT_STEPS],
    [
        "matrixcolor",
        [
            "None",
            "BrightnessMatrix",
            "ColorizeMatrix",
            "HueMatrix",
            "IdentityMatrix",
            "InvertMatrix",
            "OpacityMatrix",
            "SaturationMatrix",
            "SepiaMatrix",
            "TintMatrix",
        ],
    ],
    ["matrixtransform", ["None", "OffsetMatrix", "RotateMatrix", "ScaleMatrix"]],
    ["unscrollable", UNSCROLLABLE],
    ["vscrollbar_unscrollable", UNSCROLLABLE],
    ["scrollbar_unscrollable", UNSCROLLABLE],
    ["alpha", ["0.0", "0.25", "0.5", "0.75", "1.0"]],
    ["zoom", ["0.5", "0.75", "1.0", "1.5"]],
    ["pos", ["(0, 0)"]],
    ["anchor", ["(0, 0)"]],
    ["matrixanchor", ["(0.5, 0.5)"]],
    ["align", ["(0.0, 0.0)", "(0.5, 0.0)", "(1.0, 0.0)", "(0.5, 0.5)", "(0.0, 1.0)", "(0.5, 1.0)", "(1.0, 1.0)"]],
    ["offset", ["(0, 0)"]],
    ["maximum", ["(0, 0)"]],
    ["minimum", ["(0, 0)"]],
    ["xysize", ["(0, 0)"]],
    ["size", ["(0, 0)"]],
    ["area", ["(0, 0, 1, 1)"]],
    ["transform.on", ["show", "hide", "hover", "idle", "appear", "selected_idle", "selected_hover"]],
    ["screen.on", ['"show"', '"hide"', '"replace"', '"replaced"']],
    ["screen.has", ["fixed", "grid", "hbox", "side", "vbox"]],
    [
        "variant",
        [
            '"large"',
            '"medium"',
            '"small"',
            '"tablet"',
            '"phone"',
            '"touch"',
            '"tv"',
            '"ouya"',
            '"firetv"',
            '"android"',
            '"ios"',
            '"mobile"',
            '"pc"',
            '"web"',
            "None",
        ],
    ],
    ["font", GUI_FONTS],
    ["text_font", GUI_FONTS],
    ["perspective", ["True", "False", "(0, 0, 0)"]],
    ["screen.spacing", ["0", "5", "10", "15", "20", "gui.navigation_spacing", "gui.pref_spacing"]],
]);

/** Returns suggested literal values for a property or clause. */
export function valuesFor(name: string): readonly string[] {
    return PROPERTY_VALUES.get(name) ?? [];
}

/** Converts Ren'Py reStructuredText docstrings to Markdown. */
export function toMarkdown(text: string): string {
    const lines: string[] = [];
    let code: string[] | null = null;
    let codeLang = "renpy";
    const endCode = () => {
        if (code?.some((line) => line.trim())) lines.push(`\`\`\`${codeLang}`, ...code, "```");
        code = null;
        codeLang = "renpy";
    };

    for (const line of text
        .replace(/:\w+:`([^`]*)`/g, "`$1`")
        .replace(/``([^`]*)``/g, "`$1`")
        .split("\n")) {
        if (code) {
            if (!line.trim() || /^\s/.test(line)) {
                code.push(line);
                continue;
            }
            endCode();
        }
        const directive = /^\.\. ([\w-]+)::\s*(.*)$/.exec(line);
        const argument = /^`[^`]+`(?:, `[^`]+`)*$/.test(line.trim());
        if (directive) {
            if (directive[1] === "code-block") {
                codeLang = directive[2].trim() || "renpy";
                code = [];
            } else if (directive[1] === "figure" || directive[1] === "image") {
                // Skip raw RST image paths in hover markdown.
            } else {
                lines.push("", directive[1] === "method" ? `**${directive[2]}**` : directive[2], "");
            }
        } else if (argument) {
            lines.push("", `${line.trim()}  `);
        } else if (line.trimEnd().endsWith("::")) {
            lines.push(line.trimEnd().replace(/\s*::$/, ":"), "");
            code = [];
        } else {
            lines.push(line);
        }
    }
    endCode();
    return lines.join("\n").trim();
}
