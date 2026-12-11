from __future__ import annotations

import re
from enum import IntEnum
from typing import NamedTuple

try:
    from renpy.lexersupport import match_logical_word, match_operator, match_string, match_whitespace
except ImportError:
    from ._fallback import match_logical_word, match_operator, match_string, match_whitespace


class TokenType(IntEnum):
    KEYWORD = 0
    STRING = 1
    NUMBER = 2
    OPERATOR = 3
    COMMENT = 4
    FUNCTION = 5
    CLASS = 6
    VARIABLE = 7
    PARAMETER = 8
    PROPERTY = 9
    TYPE = 10
    NAMESPACE = 11
    LABEL = 12
    DECORATOR = 13
    ENUM = 14


class TokenModifier(IntEnum):
    DECLARATION = 0
    DEFINITION = 1
    READONLY = 2
    DEPRECATED = 3
    DEFAULT_LIBRARY = 4
    MODIFICATION = 5


TOKEN_TYPE_NAMES = [t.name.lower() for t in TokenType]
TOKEN_MODIFIER_NAMES = [m.name.lower() for m in TokenModifier]


class SemanticToken(NamedTuple):
    line: int
    col: int
    length: int
    token_type: TokenType
    modifiers: int = 0


RENPY_STATEMENTS = frozenset({
    "init", "label", "jump", "call", "return", "menu", "show", "hide",
    "scene", "play", "stop", "queue", "voice", "sound", "image",
    "transform", "screen", "style", "define", "default", "python",
    "if", "elif", "else", "while", "for", "pass", "window", "camera",
    "translate", "layeredimage", "testcase", "testsuite", "monologue",
    "pause", "with", "at", "as", "behind", "onlayer", "zorder",
    "expression", "animation", "contains", "parallel", "block", "choice",
    "repeat", "time", "on", "event", "function", "knot", "warp",
    "circles", "clockwise", "counterclockwise", "take", "del", "clear",
    "variant", "vbox", "hbox", "fixed", "frame", "text", "sensitive",
    "add", "use", "key", "timer", "bar", "vbar", "hotspot", "hotbar",
    "imagemap", "viewport", "mousearea", "side", "grid", "null",
    "input", "textbutton", "button", "drag",
    "draggroup", "nearrect", "live", "live2d", "model", "layer",
    "group", "attribute", "nopredict", "always", "auto", "set",
    "early", "in", "from", "offset", "rpy", "double", "single",
    "extend", "nvl", "fadeout",
})

PYTHON_KEYWORDS = frozenset({
    "False", "None", "True", "and", "as", "assert", "async", "await",
    "break", "class", "continue", "def", "del", "elif", "else",
    "except", "finally", "for", "from", "global", "if", "import",
    "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise",
    "return", "try", "while", "with", "yield",
})

ATL_KEYWORDS = frozenset({
    "contains", "parallel", "block", "choice", "repeat", "time",
    "on", "event", "function", "knot", "warp", "circles",
    "clockwise", "counterclockwise", "linear", "ease", "easein",
    "easeout", "easeinout", "pause", "subpixel",
})

ATL_PROPERTIES = frozenset({
    "xpos", "ypos", "pos", "xanchor", "yanchor", "anchor",
    "xalign", "yalign", "align", "xoffset", "yoffset", "offset",
    "xcenter", "ycenter", "xzoom", "yzoom", "zoom", "rotate",
    "rotate_pad", "crop", "corner1", "corner2", "size", "width",
    "height", "alpha", "additive", "around", "xaround", "yaround",
    "xsize", "ysize", "xpad", "ypad", "pad", "xtile", "ytile",
    "matrixcolor", "matrixtransform", "blur", "mesh", "shader",
    "uniform", "xpan", "ypan", "delay", "events", "xmargin",
    "ymargin", "margin", "xmaximum", "ymaximum", "maximum",
    "xminimum", "yminimum", "minimum", "xfill", "yfill", "fill",
    "xspacing", "yspacing", "spacing", "first_spacing",
    "line_spacing", "line_leading", "layout", "subtitle_width",
    "slow_cps", "slow_abortable", "adjust_spacing", "mipmap",
    "perspective", "texture", "child", "children",
})

SCREEN_KEYWORDS = frozenset({
    "add", "bar", "button", "drag", "draggroup", "fixed", "frame",
    "grid", "hotbar", "hotspot", "hbox", "image", "imagemap",
    "input", "key", "label", "mousearea", "nearrect", "null",
    "side", "text", "textbutton", "timer", "use", "vbar", "viewport",
    "vbox", "window", "live", "live2d", "model", "layer",
    "default", "python", "if", "elif", "else", "for", "while",
    "pass", "on", "showif", "has", "style_group", "style_prefix",
    "variant", "modal", "tag", "zorder", "at", "sensitive",
})

STYLE_PROPERTIES = frozenset({
    "background", "foreground", "size_group", "xminimum", "yminimum",
    "xmaximum", "ymaximum", "xpadding", "ypadding", "padding",
    "xmargin", "ymargin", "margin", "xfill", "yfill", "fill",
    "xalign", "yalign", "align", "xpos", "ypos", "pos",
    "xanchor", "yanchor", "anchor", "xoffset", "yoffset", "offset",
    "xsize", "ysize", "size", "spacing", "first_spacing",
    "line_spacing", "line_leading", "layout", "subtitle_width",
    "slow_cps", "slow_abortable", "adjust_spacing", "mipmap",
    "font", "bold", "italics", "underline", "strikethrough",
    "color", "black_color", "kerning", "language", "textalign",
    "antialias", "vertical", "outline_scaling", "outlines",
    "insensitive_color", "hover_color", "selected_color",
    "selected_insensitive_color", "selected_hover_color",
    "idle_color", "selected_idle_color", "insensitive_background", "hover_background", "idle_background",
    "selected_background", "selected_idle_background",
    "selected_hover_background", "selected_insensitive_background",
    "insensitive_foreground", "hover_foreground", "idle_foreground",
    "selected_foreground", "selected_idle_foreground",
    "selected_hover_foreground", "selected_insensitive_foreground",
    "sound", "mouse", "focus_mask", "child", "children",
    "prefix", "suffix", "box_layout", "box_wrap", "box_wrap_spacing",
    "box_reverse", "order_reverse", "xspacing", "yspacing",
    "first_indent", "rest_indent", "hyperlink_functions",
    "rubysize", "ruby_style", "ruby_yoffset", "hinting",
    "hinting_mode", "shader", "uniform", "mesh", "texture",
    "perspective", "xpan", "ypan", "xzoom", "yzoom", "zoom",
    "rotate", "rotate_pad", "crop", "corner1", "corner2",
    "alpha", "additive", "around", "xaround", "yaround",
    "xtile", "ytile", "matrixcolor", "matrixtransform", "blur",
    "events", "delay", "focus", "default_focus", "modal",
    "zorder", "at", "transform", "clipping", "xclipping",
    "yclipping", "adjust_viewport", "xadjustment", "yadjustment",
    "scrollbars", "draggable", "droppable", "drag_name",
    "drag_handle", "drag_joined", "drag_raise", "dragged",
    "dropped", "drop_allowable", "drag_group", "drag_momentum",
    "mouse_drop", "unscrollable", "edgescroll", "arrowkeys",
    "pagekeys", "side_xpos", "side_ypos",
    "side_xalign", "side_yalign", "side_spacing", "caret",
    "caret_blink", "caret_offset", "updates", "action",
    "activate_action", "activate_sound", "hover_sound",
    "alternate_action", "tooltip", "selected", "default",
    "style_group", "style_prefix", "style_suffix", "properties",
    "arguments", "text_style", "text_size", "text_font",
    "text_bold", "text_italics", "text_color", "text_outlines",
    "text_slow_cps", "text_adjust_spacing", "text_hinting",
    "text_hinting_mode", "text_kerning", "text_language",
    "text_layout", "text_line_spacing", "text_line_leading",
    "text_textalign", "text_vertical", "text_ruby_style",
    "text_ruby_yoffset", "text_antialias", "text_outline_scaling",
    "text_mipmap", "left_bar", "right_bar", "top_bar", "bottom_bar",
    "left_gutter", "right_gutter", "top_gutter", "bottom_gutter",
    "thumb", "thumb_shadow", "thumb_offset", "bar_invert", "bar_resizing", "bar_vertical",
    "keyboard_focus", "key_events", "fullsize", "pixel_width",
    "enable_outlines", "text_pixel_width",
})

WORD_KEYWORDS = frozenset({
    "and", "or", "not", "in", "is", "True", "False", "None",
})

NUMBER_RE = re.compile(r"(\+|\-)?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?")

STATEMENT_NAME_KEYWORDS = frozenset({
    "label", "jump", "call", "show", "hide", "scene", "play",
    "stop", "queue", "voice", "image", "transform", "screen",
    "style", "define", "default", "menu", "init", "python",
    "if", "elif", "else", "while", "for", "return", "pass",
    "window", "camera", "translate", "layeredimage", "testcase",
    "testsuite", "monologue", "pause",
})

DECLARATION_KEYWORDS = frozenset({
    "label", "screen", "transform", "image", "layeredimage",
    "define", "default", "style", "testcase", "testsuite",
})


class _LineContext:
    __slots__ = (
        "atl_indent",
        "in_atl_block",
        "in_layeredimage_block",
        "in_monologue",
        "in_python_block",
        "in_screen_block",
        "in_style_block",
        "in_triple_string",
        "layeredimage_indent",
        "monologue_indent",
        "python_indent",
        "screen_indent",
        "statement_keyword",
        "style_indent",
        "triple_quote_char",
    )

    def __init__(self) -> None:
        self.in_python_block = False
        self.python_indent = 0
        self.in_atl_block = False
        self.atl_indent = 0
        self.in_screen_block = False
        self.screen_indent = 0
        self.in_style_block = False
        self.style_indent = 0
        self.in_layeredimage_block = False
        self.layeredimage_indent = 0
        self.in_monologue = False
        self.monologue_indent = 0
        self.in_triple_string = False
        self.triple_quote_char = ""
        self.statement_keyword = ""


def _indent_of(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _scan_python_line(line: str, lineno: int, col_offset: int = 0) -> list[SemanticToken]:
    tokens: list[SemanticToken] = []
    pos = col_offset
    length = len(line)

    while pos < length:
        if ws := match_whitespace(line, pos):
            pos = ws
            continue

        c = line[pos]

        if c == "#":
            tokens.append(SemanticToken(lineno, pos, length - pos, TokenType.COMMENT))
            break

        if c in "\"'":
            result = match_string(line, pos, pos)
            if result is not None and result != -1:
                end = result[0]
                tokens.append(SemanticToken(lineno, pos, end - pos, TokenType.STRING))
                pos = end
                continue
            tokens.append(SemanticToken(lineno, pos, 1, TokenType.STRING))
            pos += 1
            continue

        if c.isdigit() or (c == "." and pos + 1 < length and line[pos + 1].isdigit()):
            m = NUMBER_RE.match(line, pos)
            if m:
                tokens.append(SemanticToken(lineno, pos, m.end() - pos, TokenType.NUMBER))
                pos = m.end()
                continue

        if word_end := match_logical_word(line, pos):
            word = line[pos:word_end]

            if word in PYTHON_KEYWORDS or word in WORD_KEYWORDS:
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.KEYWORD))
            elif word in ("def", "class"):
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.KEYWORD))
                rest = line[word_end:].lstrip()
                if rest:
                    name_start = word_end + (len(line[word_end:]) - len(rest))
                    if name_end := match_logical_word(line, name_start):
                        name = line[name_start:name_end]
                        tt = TokenType.FUNCTION if word == "def" else TokenType.CLASS
                        tokens.append(SemanticToken(lineno, name_start, len(name), tt, 1 << TokenModifier.DECLARATION))
                        pos = name_end
                        continue
            elif word[0].isupper() and word not in ("True", "False", "None"):
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.CLASS))
            elif word in ("self", "cls"):
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.VARIABLE, 1 << TokenModifier.READONLY))
            elif NUMBER_RE.fullmatch(word):
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.NUMBER))
            else:
                next_non_ws = word_end
                while next_non_ws < length and line[next_non_ws] == " ":
                    next_non_ws += 1
                if next_non_ws < length and line[next_non_ws] == "(":
                    tokens.append(SemanticToken(lineno, pos, len(word), TokenType.FUNCTION))
                else:
                    tokens.append(SemanticToken(lineno, pos, len(word), TokenType.VARIABLE))

            pos = word_end
            continue

        if op_end := match_operator(line, pos):
            tokens.append(SemanticToken(lineno, pos, op_end - pos, TokenType.OPERATOR))
            pos = op_end
            continue

        if c == "@":
            tokens.append(SemanticToken(lineno, pos, 1, TokenType.DECORATOR))
            pos += 1
            if word_end := match_logical_word(line, pos):
                tokens.append(SemanticToken(lineno, pos, word_end - pos, TokenType.DECORATOR))
                pos = word_end
            continue

        pos += 1

    return tokens


def _scan_renpy_line(line: str, lineno: int, ctx: _LineContext) -> list[SemanticToken]:
    tokens: list[SemanticToken] = []
    stripped = line.lstrip(" ")
    indent = len(line) - len(stripped)
    pos = indent
    length = len(line)

    if not stripped or stripped.startswith("#"):
        if stripped.startswith("#"):
            tokens.append(SemanticToken(lineno, indent, length - indent, TokenType.COMMENT))
        return tokens

    if stripped.startswith("$"):
        tokens.append(SemanticToken(lineno, indent, 1, TokenType.KEYWORD))
        tokens.extend(_scan_python_line(line, lineno, indent + 1))
        return tokens

    first_word_end = match_logical_word(line, pos)
    if not first_word_end:
        return _scan_generic(line, lineno, pos)

    first_word = line[pos:first_word_end]

    if first_word == "init":
        tokens.append(SemanticToken(lineno, pos, 4, TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        if pos < length and line[pos] == "-" and pos + 1 < length and line[pos + 1].isdigit():
            num_end = pos + 1
            while num_end < length and line[num_end].isdigit():
                num_end += 1
            tokens.append(SemanticToken(lineno, pos, num_end - pos, TokenType.NUMBER))
            pos = num_end
            while pos < length and line[pos] == " ":
                pos += 1
            next2_end = match_logical_word(line, pos)
            if next2_end:
                next2 = line[pos:next2_end]
                if next2 == "python":
                    tokens.append(SemanticToken(lineno, pos, 6, TokenType.KEYWORD))
                    ctx.in_python_block = True
                    ctx.python_indent = indent
                    pos = next2_end
                else:
                    tokens.append(SemanticToken(lineno, pos, len(next2), TokenType.KEYWORD))
                    pos = next2_end
            tokens.extend(_scan_generic(line, lineno, pos))
            return tokens
        next_end = match_logical_word(line, pos)
        if next_end:
            next_word = line[pos:next_end]
            if next_word == "python":
                tokens.append(SemanticToken(lineno, pos, 6, TokenType.KEYWORD))
                ctx.in_python_block = True
                ctx.python_indent = indent
                pos = next_end
                while pos < length and line[pos] == " ":
                    pos += 1
                rest = line[pos:].strip()
                if rest.startswith("in"):
                    tokens.append(SemanticToken(lineno, pos, 2, TokenType.KEYWORD))
                    pos += 2
                    while pos < length and line[pos] == " ":
                        pos += 1
                    name_end = match_logical_word(line, pos)
                    if name_end:
                        tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.NAMESPACE, 1 << TokenModifier.DECLARATION))
                        pos = name_end
                if pos < length and line[pos:].strip() == ":":
                    colon_pos = line.rindex(":")
                    tokens.append(SemanticToken(lineno, colon_pos, 1, TokenType.OPERATOR))
                return tokens
            elif next_word == "offset":
                tokens.append(SemanticToken(lineno, pos, 6, TokenType.KEYWORD))
                pos = next_end
                tokens.extend(_scan_generic(line, lineno, pos))
                return tokens
            elif next_word.isdigit() or (next_word.startswith("-") and next_word[1:].isdigit()):
                tokens.append(SemanticToken(lineno, pos, len(next_word), TokenType.NUMBER))
                pos = next_end
                while pos < length and line[pos] == " ":
                    pos += 1
                next2_end = match_logical_word(line, pos)
                if next2_end:
                    next2 = line[pos:next2_end]
                    if next2 == "python":
                        tokens.append(SemanticToken(lineno, pos, 6, TokenType.KEYWORD))
                        ctx.in_python_block = True
                        ctx.python_indent = indent
                        pos = next2_end
                        if pos < length and line[pos:].strip() == ":":
                            colon_pos = line.rindex(":")
                            tokens.append(SemanticToken(lineno, colon_pos, 1, TokenType.OPERATOR))
                        return tokens
                    tokens.append(SemanticToken(lineno, pos, len(next2), TokenType.KEYWORD))
                    pos = next2_end
                tokens.extend(_scan_generic(line, lineno, pos))
                return tokens
            else:
                tokens.append(SemanticToken(lineno, pos, len(next_word), TokenType.KEYWORD))
                pos = next_end
                ctx.statement_keyword = next_word
                if next_word == "screen":
                    ctx.in_screen_block = True
                    ctx.screen_indent = indent
                elif next_word == "style":
                    ctx.in_style_block = True
                    ctx.style_indent = indent
                tokens.extend(_scan_statement_rest(line, lineno, pos, next_word, ctx))
                return tokens
        return tokens

    if first_word == "python":
        tokens.append(SemanticToken(lineno, pos, 6, TokenType.KEYWORD))
        ctx.in_python_block = True
        ctx.python_indent = indent
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        next_end = match_logical_word(line, pos)
        if next_end:
            next_word = line[pos:next_end]
            if next_word == "early":
                tokens.append(SemanticToken(lineno, pos, 5, TokenType.KEYWORD))
                pos = next_end
                while pos < length and line[pos] == " ":
                    pos += 1
                next2_end = match_logical_word(line, pos)
                if next2_end:
                    next2 = line[pos:next2_end]
                    if next2 == "in":
                        tokens.append(SemanticToken(lineno, pos, 2, TokenType.KEYWORD))
                        pos = next2_end
                        while pos < length and line[pos] == " ":
                            pos += 1
                        name_end = match_logical_word(line, pos)
                        if name_end:
                            tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.NAMESPACE, 1 << TokenModifier.DECLARATION))
                            pos = name_end
        if pos < length and line[pos:].strip() == ":":
            colon_pos = line.rindex(":")
            tokens.append(SemanticToken(lineno, colon_pos, 1, TokenType.OPERATOR))
        return tokens

    if first_word in ("show", "hide", "scene"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        ctx.statement_keyword = first_word
        pos = first_word_end
        tokens.extend(_scan_image_statement(line, lineno, pos, ctx))
        return tokens

    if first_word in ("play", "stop", "queue"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        ctx.statement_keyword = first_word
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        chan_end = match_logical_word(line, pos)
        if chan_end:
            tokens.append(SemanticToken(lineno, pos, chan_end - pos, TokenType.NAMESPACE))
            pos = chan_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("define", "default"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        name_end = match_logical_word(line, pos)
        if name_end:
            name = line[pos:name_end]
            if name == "persistent":
                tokens.append(SemanticToken(lineno, pos, len(name), TokenType.NAMESPACE))
                pos = name_end
                if pos < length and line[pos] == ".":
                    tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
                    pos += 1
                    name2_end = match_logical_word(line, pos)
                    if name2_end:
                        tokens.append(SemanticToken(lineno, pos, name2_end - pos, TokenType.VARIABLE, 1 << TokenModifier.DECLARATION))
                        pos = name2_end
            else:
                tokens.append(SemanticToken(lineno, pos, len(name), TokenType.VARIABLE, 1 << TokenModifier.DECLARATION))
                pos = name_end
                if pos < length and line[pos] == ".":
                    tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
                    pos += 1
                    name2_end = match_logical_word(line, pos)
                    if name2_end:
                        tokens.append(SemanticToken(lineno, pos, name2_end - pos, TokenType.PROPERTY))
                        pos = name2_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("menu",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        if pos < length and line[pos] not in (":", ""):
            name_end = match_logical_word(line, pos)
            if name_end:
                tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.LABEL, 1 << TokenModifier.DECLARATION))
                pos = name_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("jump", "call"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        if pos < length and line[pos] == ".":
            tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
            pos += 1
        name_end = match_logical_word(line, pos)
        if name_end:
            tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.LABEL))
            pos = name_end
            if pos < length and line[pos] == ".":
                tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
                pos += 1
                name2_end = match_logical_word(line, pos)
                if name2_end:
                    tokens.append(SemanticToken(lineno, pos, name2_end - pos, TokenType.LABEL))
                    pos = name2_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("label",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        if pos < length and line[pos] == ".":
            tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
            pos += 1
        name_end = match_logical_word(line, pos)
        if name_end:
            tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.LABEL, 1 << TokenModifier.DECLARATION))
            pos = name_end
            if pos < length and line[pos] == ".":
                tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
                pos += 1
                name2_end = match_logical_word(line, pos)
                if name2_end:
                    tokens.append(SemanticToken(lineno, pos, name2_end - pos, TokenType.LABEL, 1 << TokenModifier.DECLARATION))
                    pos = name2_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("translate",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        name_end = match_logical_word(line, pos)
        if name_end:
            tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.NAMESPACE))
            pos = name_end
            while pos < length and line[pos] == " ":
                pos += 1
            label_end = match_logical_word(line, pos)
            if label_end:
                tokens.append(SemanticToken(lineno, pos, label_end - pos, TokenType.LABEL))
                pos = label_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in STATEMENT_NAME_KEYWORDS:
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        ctx.statement_keyword = first_word

        if first_word == "screen":
            ctx.in_screen_block = True
            ctx.screen_indent = indent
        elif first_word == "style":
            ctx.in_style_block = True
            ctx.style_indent = indent
        elif first_word == "transform":
            ctx.in_atl_block = True
            ctx.atl_indent = indent
        elif first_word == "layeredimage":
            ctx.in_layeredimage_block = True
            ctx.layeredimage_indent = indent
        elif first_word == "monologue":
            ctx.in_monologue = True
            ctx.monologue_indent = indent

        pos = first_word_end
        tokens.extend(_scan_statement_rest(line, lineno, pos, first_word, ctx))
        return tokens

    if first_word in ("if", "elif", "while"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        tokens.extend(_scan_python_line(line, lineno, pos))
        return tokens

    if first_word in ("for",):
        tokens.append(SemanticToken(lineno, pos, 3, TokenType.KEYWORD))
        pos = first_word_end
        tokens.extend(_scan_python_line(line, lineno, pos))
        return tokens

    if first_word in ("return", "pass"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        tokens.extend(_scan_python_line(line, lineno, pos))
        return tokens

    if first_word in ("with", "at", "as", "behind", "onlayer", "zorder"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("image",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        name_parts = []
        while pos < length:
            ne = match_logical_word(line, pos)
            if ne:
                name_parts.append((pos, ne))
                pos = ne
                while pos < length and line[pos] == " ":
                    pos += 1
            elif pos < length and line[pos] == "=":
                break
            else:
                break
        for i, (s, e) in enumerate(name_parts):
            tokens.append(SemanticToken(lineno, s, e - s, TokenType.ENUM, 1 << TokenModifier.DECLARATION if i == 0 else 0))
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("layeredimage",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        name_parts = []
        while pos < length:
            ne = match_logical_word(line, pos)
            if ne:
                name_parts.append((pos, ne))
                pos = ne
                while pos < length and line[pos] == " ":
                    pos += 1
            elif pos < length and line[pos] == ":":
                break
            else:
                break
        for i, (s, e) in enumerate(name_parts):
            tokens.append(SemanticToken(lineno, s, e - s, TokenType.ENUM, 1 << TokenModifier.DECLARATION if i == 0 else 0))
        ctx.in_layeredimage_block = True
        ctx.layeredimage_indent = indent
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("camera",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        name_end = match_logical_word(line, pos)
        if name_end:
            tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.NAMESPACE))
            pos = name_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("pause",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("window",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("monologue",):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        ctx.in_monologue = True
        ctx.monologue_indent = indent
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if first_word in ("testcase", "testsuite"):
        tokens.append(SemanticToken(lineno, pos, len(first_word), TokenType.KEYWORD))
        pos = first_word_end
        while pos < length and line[pos] == " ":
            pos += 1
        name_end = match_logical_word(line, pos)
        if name_end:
            tokens.append(SemanticToken(lineno, pos, name_end - pos, TokenType.CLASS, 1 << TokenModifier.DECLARATION))
            pos = name_end
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    say_result = _try_say_statement(line, lineno, pos, first_word, first_word_end)
    if say_result is not None:
        return say_result

    return _scan_generic(line, lineno, indent)


def _try_say_statement(line: str, lineno: int, pos: int, first_word: str, first_word_end: int) -> list[SemanticToken] | None:
    length = len(line)
    p = first_word_end
    while p < length and line[p] == " ":
        p += 1

    if p >= length:
        return None

    if line[p] in "\"'`":
        tokens = [SemanticToken(lineno, pos, len(first_word), TokenType.VARIABLE)]
        result = match_string(line, p, p)
        if result is not None and result != -1:
            tokens.append(SemanticToken(lineno, p, result[0] - p, TokenType.STRING))
        else:
            tokens.append(SemanticToken(lineno, p, length - p, TokenType.STRING))
        return tokens

    return None


def _scan_statement_rest(line: str, lineno: int, pos: int, keyword: str, ctx: _LineContext) -> list[SemanticToken]:
    length = len(line)
    tokens: list[SemanticToken] = []

    while pos < length and line[pos] == " ":
        pos += 1

    if keyword in ("screen", "transform", "style", "label"):
        name_end = match_logical_word(line, pos)
        if name_end:
            if keyword == "screen":
                tt = TokenType.CLASS
            elif keyword == "transform":
                tt = TokenType.TYPE
            elif keyword == "style":
                tt = TokenType.PROPERTY
            else:
                tt = TokenType.LABEL
            tokens.append(SemanticToken(lineno, pos, name_end - pos, tt, 1 << TokenModifier.DECLARATION))
            pos = name_end

            while pos < length and line[pos] == " ":
                pos += 1

            if pos < length and line[pos] == "(":
                tokens.extend(_scan_generic(line, lineno, pos))
                return tokens

    if keyword in ("screen", "transform", "style", "label", "testcase", "testsuite"):
        while pos < length and line[pos] == " ":
            pos += 1
        if pos < length and line[pos] == "(":
            tokens.extend(_scan_generic(line, lineno, pos))
            return tokens

    tokens.extend(_scan_generic(line, lineno, pos))
    return tokens


def _scan_image_statement(line: str, lineno: int, pos: int, ctx: _LineContext) -> list[SemanticToken]:
    length = len(line)
    tokens: list[SemanticToken] = []

    while pos < length and line[pos] == " ":
        pos += 1

    name_parts = []
    while pos < length:
        ne = match_logical_word(line, pos)
        if ne:
            word = line[pos:ne]
            if word in ("at", "as", "behind", "onlayer", "with", "zorder", "expression"):
                break
            name_parts.append((pos, ne))
            pos = ne
            while pos < length and line[pos] == " ":
                pos += 1
        else:
            break

    for i, (s, e) in enumerate(name_parts):
        tokens.append(SemanticToken(lineno, s, e - s, TokenType.ENUM))

    while pos < length:
        while pos < length and line[pos] == " ":
            pos += 1
        if pos >= length:
            break
        kw_end = match_logical_word(line, pos)
        if kw_end:
            kw = line[pos:kw_end]
            if kw in ("at", "as", "behind", "onlayer", "with", "zorder", "expression"):
                tokens.append(SemanticToken(lineno, pos, len(kw), TokenType.KEYWORD))
                pos = kw_end
                while pos < length and line[pos] == " ":
                    pos += 1

                if kw == "at":
                    while pos < length:
                        ne = match_logical_word(line, pos)
                        if ne:
                            tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.TYPE))
                            pos = ne
                            while pos < length and line[pos] == " ":
                                pos += 1
                            if pos < length and line[pos] == ",":
                                tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
                                pos += 1
                                while pos < length and line[pos] == " ":
                                    pos += 1
                                continue
                        break
                elif kw == "with":
                    ne = match_logical_word(line, pos)
                    if ne:
                        tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.TYPE))
                        pos = ne
                elif kw == "onlayer":
                    ne = match_logical_word(line, pos)
                    if ne:
                        tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.NAMESPACE))
                        pos = ne
                elif kw == "zorder":
                    ne = match_logical_word(line, pos)
                    if ne:
                        tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.NUMBER))
                        pos = ne
                else:
                    ne = match_logical_word(line, pos)
                    if ne:
                        tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.VARIABLE))
                        pos = ne
                continue
        break

    tokens.extend(_scan_generic(line, lineno, pos))
    return tokens


def _scan_generic(line: str, lineno: int, pos: int) -> list[SemanticToken]:
    tokens: list[SemanticToken] = []
    length = len(line)

    while pos < length:
        if ws := match_whitespace(line, pos):
            pos = ws
            continue

        c = line[pos]

        if c == "#":
            tokens.append(SemanticToken(lineno, pos, length - pos, TokenType.COMMENT))
            break

        if c in "\"'`":
            prefix_start = pos
            result = match_string(line, pos, pos)
            if result is not None and result != -1:
                end = result[0]
                tokens.append(SemanticToken(lineno, prefix_start, end - prefix_start, TokenType.STRING))
                pos = end
                continue
            elif result == -1:
                tokens.append(SemanticToken(lineno, prefix_start, length - prefix_start, TokenType.STRING))
                break
            pos += 1
            continue

        if c.isdigit() or (c == "." and pos + 1 < length and line[pos + 1].isdigit()):
            m = NUMBER_RE.match(line, pos)
            if m:
                tokens.append(SemanticToken(lineno, pos, m.end() - pos, TokenType.NUMBER))
                pos = m.end()
                continue

        if word_end := match_logical_word(line, pos):
            word = line[pos:word_end]

            if word in RENPY_STATEMENTS or word in PYTHON_KEYWORDS or word in WORD_KEYWORDS:
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.KEYWORD))
            elif word in ATL_PROPERTIES or word in STYLE_PROPERTIES:
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.PROPERTY))
            elif word in ATL_KEYWORDS or word in SCREEN_KEYWORDS or word in ("True", "False", "None"):
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.KEYWORD))
            elif NUMBER_RE.fullmatch(word):
                tokens.append(SemanticToken(lineno, pos, len(word), TokenType.NUMBER))
            else:
                next_non_ws = word_end
                while next_non_ws < length and line[next_non_ws] == " ":
                    next_non_ws += 1
                if next_non_ws < length and line[next_non_ws] == "(":
                    tokens.append(SemanticToken(lineno, pos, len(word), TokenType.FUNCTION))
                elif next_non_ws < length and line[next_non_ws] == "=":
                    tokens.append(SemanticToken(lineno, pos, len(word), TokenType.PROPERTY))
                else:
                    tokens.append(SemanticToken(lineno, pos, len(word), TokenType.VARIABLE))

            pos = word_end
            continue

        if op_end := match_operator(line, pos):
            tokens.append(SemanticToken(lineno, pos, op_end - pos, TokenType.OPERATOR))
            pos = op_end
            continue

        pos += 1

    return tokens


def tokenize(source: str) -> list[SemanticToken]:
    lines = source.split("\n")
    ctx = _LineContext()
    all_tokens: list[SemanticToken] = []

    for lineno, line in enumerate(lines):
        if ctx.in_triple_string:
            end_idx = line.find(ctx.triple_quote_char)
            if end_idx >= 0:
                all_tokens.append(SemanticToken(lineno, 0, end_idx + 3, TokenType.STRING))
                ctx.in_triple_string = False
                rest = line[end_idx + 3:]
                if rest.strip():
                    all_tokens.extend(_scan_generic(line, lineno, end_idx + 3))
            else:
                all_tokens.append(SemanticToken(lineno, 0, len(line), TokenType.STRING))
            continue

        if not line.strip():
            continue

        indent = _indent_of(line)

        if ctx.in_python_block:
            if indent <= ctx.python_indent and line.strip():
                ctx.in_python_block = False
            else:
                all_tokens.extend(_scan_python_line(line, lineno))
                continue

        if ctx.in_atl_block:
            if indent <= ctx.atl_indent and line.strip():
                ctx.in_atl_block = False
            else:
                all_tokens.extend(_scan_atl_line(line, lineno))
                continue

        if ctx.in_screen_block:
            if indent <= ctx.screen_indent and line.strip():
                ctx.in_screen_block = False
            else:
                all_tokens.extend(_scan_screen_line(line, lineno))
                continue

        if ctx.in_style_block:
            if indent <= ctx.style_indent and line.strip():
                ctx.in_style_block = False
            else:
                all_tokens.extend(_scan_style_line(line, lineno))
                continue

        if ctx.in_layeredimage_block:
            if indent <= ctx.layeredimage_indent and line.strip():
                ctx.in_layeredimage_block = False
            else:
                all_tokens.extend(_scan_layeredimage_line(line, lineno))
                continue

        if ctx.in_monologue:
            stripped = line.strip()
            if indent <= ctx.monologue_indent and stripped:
                first = stripped.split()[0] if stripped.split() else ""
                if first in RENPY_STATEMENTS or first.startswith("$"):
                    ctx.in_monologue = False
                else:
                    all_tokens.append(SemanticToken(lineno, 0, len(line), TokenType.STRING))
                    continue
            else:
                all_tokens.append(SemanticToken(lineno, 0, len(line), TokenType.STRING))
                continue

        try:
            all_tokens.extend(_scan_renpy_line(line, lineno, ctx))
        except Exception:  # noqa: BLE001 - tokenization must degrade safely per line
            all_tokens.append(SemanticToken(lineno, 0, len(line), TokenType.STRING))
            _reset_context_if_corrupted(line, ctx)

        if not ctx.in_triple_string:
            _check_triple_string_open(line, lineno, ctx)

    return _split_string_tags(all_tokens, lines)


def _reset_context_if_corrupted(line: str, ctx: _LineContext) -> None:
    """Reset block context flags if the line doesn't look like it belongs in the current block."""
    stripped = line.strip()
    if not stripped:
        return

    first_word = stripped.split()[0] if stripped.split() else ""

    if ctx.in_atl_block and first_word in RENPY_STATEMENTS and first_word not in ATL_KEYWORDS:
        ctx.in_atl_block = False

    if ctx.in_screen_block and first_word in RENPY_STATEMENTS and first_word not in SCREEN_KEYWORDS:
        ctx.in_screen_block = False

    if ctx.in_layeredimage_block and first_word in RENPY_STATEMENTS and first_word not in _LAYEREDIMAGE_KEYWORDS:
        ctx.in_layeredimage_block = False

    if ctx.in_monologue and (first_word in RENPY_STATEMENTS or first_word.startswith("$")):
        ctx.in_monologue = False


_TRIPLE_QUOTE_RE = re.compile(r'("""|\'\'\')')


def _check_triple_string_open(line: str, lineno: int, ctx: _LineContext) -> None:
    """Detect if a line opens a triple-quoted string that doesn't close on the same line."""
    stripped = line.lstrip(" ")
    if stripped.startswith("#"):
        return

    for m in _TRIPLE_QUOTE_RE.finditer(line):
        quote = m.group(1)
        after_open = m.end()
        close_idx = line.find(quote, after_open)
        if close_idx == -1:
            ctx.in_triple_string = True
            ctx.triple_quote_char = quote
            return


_TEXT_TAG_RE = re.compile(r"(\{[^}]*\}|\[[^\]]*\])")


def _split_string_tags(tokens: list[SemanticToken], lines: list[str]) -> list[SemanticToken]:
    result: list[SemanticToken] = []
    for tok in tokens:
        if tok.token_type != TokenType.STRING or tok.length < 4:
            result.append(tok)
            continue

        try:
            line = lines[tok.line]
            text = line[tok.col:tok.col + tok.length]
        except (IndexError, AttributeError):
            result.append(tok)
            continue

        if "{" not in text and "[" not in text:
            result.append(tok)
            continue

        parts = _TEXT_TAG_RE.split(text)
        if len(parts) <= 1:
            result.append(tok)
            continue

        offset = 0
        for part in parts:
            if not part:
                continue
            if part.startswith("{") and part.endswith("}"):
                result.append(SemanticToken(tok.line, tok.col + offset, len(part), TokenType.DECORATOR))
            elif part.startswith("[") and part.endswith("]"):
                result.append(SemanticToken(tok.line, tok.col + offset, len(part), TokenType.VARIABLE))
            else:
                result.append(SemanticToken(tok.line, tok.col + offset, len(part), TokenType.STRING))
            offset += len(part)

    return result


def _scan_atl_line(line: str, lineno: int) -> list[SemanticToken]:
    stripped = line.lstrip(" ")
    indent = len(line) - len(stripped)

    if stripped.startswith("#"):
        return [SemanticToken(lineno, indent, len(line) - indent, TokenType.COMMENT)]

    pos = indent
    length = len(line)

    word_end = match_logical_word(line, pos)
    if not word_end:
        return _scan_generic(line, lineno, pos)

    word = line[pos:word_end]

    if word in ATL_KEYWORDS:
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("group", "attribute", "always", "variant", "choice", "if", "else", "pass"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end
        while pos < length and line[pos] == " ":
            pos += 1
        ne = match_logical_word(line, pos)
        if ne and word in ("group", "attribute"):
            tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.ENUM, 1 << TokenModifier.DECLARATION))
            pos = ne
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in ATL_PROPERTIES:
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.PROPERTY)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("on", "event"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end
        while pos < length and line[pos] == " ":
            pos += 1
        ne = match_logical_word(line, pos)
        if ne:
            tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.LABEL))
            pos = ne
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in ("function",):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end
        while pos < length and line[pos] == " ":
            pos += 1
        ne = match_logical_word(line, pos)
        if ne:
            tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.FUNCTION))
            pos = ne
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in ("contains", "parallel", "block", "choice"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("with",):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end
        while pos < length and line[pos] == " ":
            pos += 1
        ne = match_logical_word(line, pos)
        if ne:
            tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.TYPE))
            pos = ne
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in ("repeat",):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("time", "pause"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("linear", "ease", "easein", "easeout", "easeinout", "subpixel",
                "easeout_quad", "easein_quad", "ease_quad",
                "easeout_cubic", "easein_cubic", "ease_cubic",
                "easeout_quart", "easein_quart", "ease_quart",
                "easeout_quint", "easein_quint", "ease_quint",
                "easeout_expo", "easein_expo", "ease_expo",
                "easeout_circ", "easein_circ", "ease_circ",
                "easeout_back", "easein_back", "ease_back",
                "easein_elastic", "easeout_elastic", "ease_elastic",
                "easein_bounce", "easeout_bounce", "ease_bounce"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.FUNCTION)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("show", "hide", "scene"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    return _scan_generic(line, lineno, indent)


def _scan_screen_line(line: str, lineno: int) -> list[SemanticToken]:
    stripped = line.lstrip(" ")
    indent = len(line) - len(stripped)

    if stripped.startswith("#"):
        return [SemanticToken(lineno, indent, len(line) - indent, TokenType.COMMENT)]

    if stripped.startswith("$"):
        tokens = [SemanticToken(lineno, indent, 1, TokenType.KEYWORD)]
        tokens.extend(_scan_python_line(line, lineno, indent + 1))
        return tokens

    pos = indent
    length = len(line)

    word_end = match_logical_word(line, pos)
    if not word_end:
        return _scan_generic(line, lineno, pos)

    word = line[pos:word_end]

    if word in ("if", "elif", "else", "for", "while", "pass", "python", "default"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end

        if word == "for":
            while pos < length and line[pos] == " ":
                pos += 1
            ne = match_logical_word(line, pos)
            if ne:
                tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.VARIABLE, 1 << TokenModifier.DECLARATION))
                pos = ne
                while pos < length and line[pos] == " ":
                    pos += 1
                if pos < length and line[pos] == ",":
                    tokens.append(SemanticToken(lineno, pos, 1, TokenType.OPERATOR))
                    pos += 1
                    while pos < length and line[pos] == " ":
                        pos += 1
                    ne2 = match_logical_word(line, pos)
                    if ne2:
                        tokens.append(SemanticToken(lineno, pos, ne2 - pos, TokenType.VARIABLE, 1 << TokenModifier.DECLARATION))
                        pos = ne2
            tokens.extend(_scan_python_line(line, lineno, pos))
            return tokens

        if word == "default":
            while pos < length and line[pos] == " ":
                pos += 1
            ne = match_logical_word(line, pos)
            if ne:
                tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.VARIABLE, 1 << TokenModifier.DECLARATION))
                pos = ne
            tokens.extend(_scan_generic(line, lineno, pos))
            return tokens

        if word in ("if", "elif", "while"):
            tokens.extend(_scan_python_line(line, lineno, pos))
            return tokens

        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in SCREEN_KEYWORDS:
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end

        if word in ("use",):
            while pos < length and line[pos] == " ":
                pos += 1
            ne = match_logical_word(line, pos)
            if ne:
                tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.CLASS))
                pos = ne
                while pos < length and line[pos] == " ":
                    pos += 1
                if pos < length and line[pos] == "(":
                    tokens.extend(_scan_generic(line, lineno, pos))
                    return tokens

        elif word in ("text", "textbutton", "label", "input"):
            while pos < length and line[pos] == " ":
                pos += 1
            if pos < length and line[pos] in "\"'`":
                result = match_string(line, pos, pos)
                if result is not None and result != -1:
                    tokens.append(SemanticToken(lineno, pos, result[0] - pos, TokenType.STRING))
                    pos = result[0]

        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in STYLE_PROPERTIES:
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.PROPERTY)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    next_non_ws = word_end
    while next_non_ws < len(line) and line[next_non_ws] == " ":
        next_non_ws += 1
    if next_non_ws < len(line) and line[next_non_ws] == "=":
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.PROPERTY)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    return _scan_generic(line, lineno, indent)


def _scan_style_line(line: str, lineno: int) -> list[SemanticToken]:
    stripped = line.lstrip(" ")
    indent = len(line) - len(stripped)

    if stripped.startswith("#"):
        return [SemanticToken(lineno, indent, len(line) - indent, TokenType.COMMENT)]

    pos = indent

    word_end = match_logical_word(line, pos)
    if not word_end:
        return _scan_generic(line, lineno, pos)

    word = line[pos:word_end]

    if word in ("take", "del", "clear", "variant", "is"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in STYLE_PROPERTIES:
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.PROPERTY)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    return _scan_generic(line, lineno, indent)


_LAYEREDIMAGE_KEYWORDS = frozenset({
    "group", "attribute", "always", "variant", "if", "elif", "else",
    "show", "hide", "pass", "choice", "block", "contains", "parallel",
    "repeat", "time", "pause", "on", "event", "function",
})


def _scan_layeredimage_line(line: str, lineno: int) -> list[SemanticToken]:
    stripped = line.lstrip(" ")
    indent = len(line) - len(stripped)

    if stripped.startswith("#"):
        return [SemanticToken(lineno, indent, len(line) - indent, TokenType.COMMENT)]

    pos = indent
    length = len(line)

    word_end = match_logical_word(line, pos)
    if not word_end:
        return _scan_generic(line, lineno, pos)

    word = line[pos:word_end]

    if word in ("group", "attribute"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end
        while pos < length and line[pos] == " ":
            pos += 1
        ne = match_logical_word(line, pos)
        if ne:
            tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.ENUM, 1 << TokenModifier.DECLARATION))
            pos = ne
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in ("always", "variant"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("if", "elif", "else", "pass"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        if word in ("if", "elif"):
            tokens.extend(_scan_python_line(line, lineno, word_end))
        else:
            tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ("show", "hide"):
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        pos = word_end
        while pos < length and line[pos] == " ":
            pos += 1
        ne = match_logical_word(line, pos)
        if ne:
            tokens.append(SemanticToken(lineno, pos, ne - pos, TokenType.ENUM))
            pos = ne
        tokens.extend(_scan_generic(line, lineno, pos))
        return tokens

    if word in _LAYEREDIMAGE_KEYWORDS:
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.KEYWORD)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    if word in ATL_PROPERTIES:
        tokens = [SemanticToken(lineno, pos, len(word), TokenType.PROPERTY)]
        tokens.extend(_scan_generic(line, lineno, word_end))
        return tokens

    return _scan_generic(line, lineno, indent)
