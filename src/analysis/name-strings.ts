/** Maps string arguments of Ren'Py functions and actions to symbol kinds. */
export type StringTarget =
    | "label"
    | "optional label"
    | "screen"
    | "optional screen"
    | "variable"
    | "screen variable"
    | "field"
    | "optional field"
    | "image"
    | "define image";

/** Position and keyword of the naming argument. */
export interface NamingArgument {
    target: StringTarget;
    index: number;
    keyword: string;
    writes?: boolean;
}

function entries(target: StringTarget, keyword: string, names: string[], index = 0, writes = false): [string, NamingArgument][] {
    return names.map((name) => [name, { target, index, keyword, writes }]);
}

const BY_FUNCTION = new Map<string, NamingArgument>([
    ...entries("label", "label", [
        "Jump",
        "Call",
        "Start",
        "Replay",
        "renpy.jump",
        "renpy.call",
        "renpy.call_in_new_context",
        "renpy.call_replay",
        "renpy.jump_out_of_context",
    ]),
    ...entries("optional label", "name", ["renpy.has_label", "renpy.seen_label", "renpy.mark_label_seen", "renpy.mark_label_unseen"]),
    ...entries("screen", "screen", ["Show", "ShowTransient", "ToggleScreen"]),
    ...entries("screen", "screen_name", ["renpy.show_screen", "renpy.call_screen"]),
    ...entries("optional screen", "screen", ["Hide", "ShowMenu", "renpy.hide_screen", "renpy.has_screen", "renpy.get_screen"]),
    ...entries("optional screen", "screen", ["renpy.get_screen_variable", "renpy.set_screen_variable"], -1),
    ...entries("variable", "variable", ["SetVariable", "ToggleVariable", "CycleVariable", "IncrementVariable"], 0, true),
    ...entries("variable", "variable", ["VariableValue", "VariableInputValue"]),
    ...entries(
        "screen variable",
        "name",
        [
            "SetScreenVariable",
            "ToggleScreenVariable",
            "CycleScreenVariable",
            "IncrementScreenVariable",
            "SetLocalVariable",
            "ToggleLocalVariable",
            "CycleLocalVariable",
            "IncrementLocalVariable",
        ],
        0,
        true
    ),
    ...entries("screen variable", "name", ["ScreenVariableValue", "ScreenVariableInputValue", "LocalVariableValue", "LocalVariableInputValue"]),
    ...entries("field", "field", ["SetField", "ToggleField", "CycleField", "IncrementField"], 1, true),
    ...entries("field", "field", ["FieldValue", "FieldInputValue"], 1),
    ...entries("field", "name", ["setattr"], 1, true),
    ...entries("field", "name", ["delattr"], 1),
    ...entries("optional field", "name", ["getattr", "hasattr"], 1),
    ...entries("image", "name", ["renpy.show", "renpy.hide", "renpy.has_image", "renpy.seen_image"]),
    ...entries("define image", "name", ["renpy.image"]),
]);

export function namingArgument(callee: string): NamingArgument | undefined {
    return BY_FUNCTION.get(callee.replace(/^(?:renpy\.)?store\./, ""));
}
