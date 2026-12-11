from __future__ import annotations

import os
import re
import threading
from typing import Any, NamedTuple

from lsprotocol import types as lsp
from pygls import uris, workspace
from pygls.lsp.server import LanguageServer

from .project import (
    _AUDIO_EXTENSIONS,
    _IMAGE_DIR_PREFIX,
    _IMAGE_EXTENSIONS,
    Project,
    ProjectIndex,
    Symbol,
    _auto_asset_name,
    _partition_parse_errors,
    child_blocks,
    declared_positional,
    entry_store,
    screen_use_lines,
    statement_signature,
)
from .tokenizer import (
    RENPY_STATEMENTS,
    TOKEN_MODIFIER_NAMES,
    TOKEN_TYPE_NAMES,
    SemanticToken,
    TokenType,
    tokenize,
)

_project: Project | None = None
_scan_done = threading.Event()
_token_cache: dict[str, tuple[int, list[int]]] = {}


def _project_or_none() -> Project | None:
    return _project


def _resolve_gamedir(root_path: str) -> tuple[str, str]:
    if os.path.isdir(os.path.join(root_path, "game")):
        gamedir = os.path.join(root_path, "game")
    else:
        gamedir = root_path

    renpy_base = root_path
    if not os.path.isdir(os.path.join(root_path, "renpy")):
        parent = os.path.dirname(root_path)
        if os.path.isdir(os.path.join(parent, "renpy")):
            renpy_base = parent

    return renpy_base, gamedir


def _registered_statement_entries() -> list[tuple[tuple[str, ...], Any]]:
    """Every statement in the runtime registry, which the ``python early``
    blocks of the engine and the project have populated. A static grammar
    cannot know this vocabulary."""
    try:
        import renpy.statements

        registry = renpy.statements.registry
    except Exception:  # noqa: BLE001
        return []
    return [(key, value) for key, value in registry.items() if key and key[0]]


def _registered_statements() -> list[tuple[str, ...]]:
    """Name tuples of the registered statements."""
    return [key for key, _callbacks in _registered_statement_entries()]


def _parse_function_keywords(parse_fn: Any) -> list[str]:
    """The keywords a statement's parse function matches, read from the
    ``l.keyword("...")`` calls in its bytecode.

    A creator-defined statement declares no grammar anywhere; its parse
    function is the only description of the syntax it accepts, so that is
    where the argument names have to come from."""
    code = getattr(parse_fn, "__code__", None)
    if code is None:
        return []

    import dis

    found: list[str] = []
    seen: set[int] = set()

    def walk(obj: Any) -> None:
        if id(obj) in seen:
            return
        seen.add(id(obj))

        # The constant is pushed immediately after the method load, so a
        # keyword stays "expected" for exactly one instruction.
        expecting = False
        for instruction in dis.get_instructions(obj):
            if expecting:
                if instruction.opname == "LOAD_CONST" and isinstance(instruction.argval, str):
                    found.append(instruction.argval)
                expecting = False
            if instruction.opname in ("LOAD_METHOD", "LOAD_ATTR") and instruction.argval == "keyword":
                expecting = True

        # Parse helpers are commonly nested inside the parse function.
        for const in obj.co_consts:
            if hasattr(const, "co_code"):
                walk(const)

    try:
        walk(code)
    except Exception:  # noqa: BLE001 - bytecode shape is version specific
        return []

    return list(dict.fromkeys(found))


def _statement_argument_keywords(first_word: str) -> list[tuple[str, str]]:
    """(keyword, what it takes) for statements starting with a word.

    A statement that declares its own signature is taken at its word; for
    the rest the keywords are recovered from the parse function's bytecode,
    which cannot say what a keyword expects after it."""
    keywords: dict[str, str] = {}

    for key, callbacks in _registered_statement_entries():
        if key[0] != first_word or not isinstance(callbacks, dict):
            continue

        declared = (statement_signature(" ".join(key)) or {}).get("keywords")
        if isinstance(declared, dict):
            for keyword, takes in declared.items():
                keywords.setdefault(str(keyword), str(takes))
            continue

        for keyword in _parse_function_keywords(callbacks.get("parse")):
            keywords.setdefault(keyword, "")

    return list(keywords.items())


def _statement_argument_values(index: ProjectIndex, first_word: str) -> list[tuple[str, str]]:
    """(name, description) the statement's positional argument is drawn from.

    A statement that declares which store its argument comes from is taken
    at its word. Otherwise it is read off the statement's own call sites:
    where those reach into a store the project fills, that store's members
    are what belongs there."""
    stores: dict[str, str] = {}

    for key, _callbacks in _registered_statement_entries():
        if key[0] != first_word:
            continue
        for entry in declared_positional(" ".join(key)):
            store = entry_store(index, entry)
            if store:
                stores.setdefault(store, str(entry.get("name") or "argument"))

    if not stores:
        for name, arguments in index.statement_arguments.items():
            if name.split()[0] != first_word:
                continue
            for argument in arguments:
                if "." not in argument:
                    continue
                namespace = argument.rsplit(".", 1)[0]
                # An attribute read off an ordinary variable is not a store,
                # and says nothing about what the statement accepts.
                if index.namespace_members(namespace):
                    stores.setdefault(namespace, "argument")

    return [
        (member, f"{store} — {first_word} {role}")
        for store, role in sorted(stores.items())
        for member in index.namespace_members(store)
    ]


def _statement_first_word(doc: workspace.TextDocument, pos: lsp.Position) -> str:
    try:
        line = doc.lines[pos.line]
    except IndexError:
        return ""
    parts = line[:pos.character].lstrip().split()
    return parts[0] if parts else ""


def _keyword_value_kinds(name: str) -> dict[str, Any]:
    """What each declared keyword expects after it."""
    declared = (statement_signature(name) or {}).get("keywords")
    if not isinstance(declared, dict):
        return {}
    return {str(keyword): takes for keyword, takes in declared.items()}


def _keyword_takes_value(keyword: str, kinds: dict[str, Any]) -> bool:
    if keyword in kinds:
        takes = kinds[keyword]
        return bool(takes) and takes not in ("flag", "none")
    # Undeclared: most keywords carry a value, and treating one as a bare
    # flag would put the whole rest of the line in the wrong slot.
    return True


def _store_items(index: ProjectIndex, store: str, description: str) -> list[lsp.CompletionItem]:
    return [
        lsp.CompletionItem(
            label=member,
            kind=lsp.CompletionItemKind.Value,
            detail=description,
            sort_text="0" + member,
        )
        for member in index.namespace_members(store)
    ]


class _StatementSlot(NamedTuple):
    """Where a cursor sits within a statement's arguments."""

    name: str
    keywords: dict[str, Any]
    # The keyword whose value comes next, if the cursor follows one.
    awaiting: str | None
    # How many positional arguments have already been written.
    positional: int
    used: set[str]


def _statement_slot(doc: workspace.TextDocument, pos: lsp.Position) -> _StatementSlot | None:
    """Work out which argument of a statement the cursor is in.

    Positional arguments are counted, and the token after a keyword that
    takes a value is attributed to that keyword rather than counted as
    another positional."""
    try:
        line = doc.lines[pos.line]
    except IndexError:
        return None

    before = line[:pos.character].lstrip()
    words = before.split()
    # A word still being typed is not yet an argument.
    if words and not before.endswith(" "):
        words = words[:-1]
    if not words:
        return None

    first_word = words[0]
    matching = [
        key for key, _callbacks in _registered_statement_entries()
        if key[0] == first_word and tuple(words[:len(key)]) == key
    ]
    if not matching:
        return None

    name_words = max(matching, key=len)
    name = " ".join(name_words)

    kinds = _keyword_value_kinds(name)
    keywords = dict(_statement_argument_keywords(first_word))

    awaiting: str | None = None
    used: set[str] = set()
    positional = 0
    for token in words[len(name_words):]:
        if awaiting is not None:
            awaiting = None
            continue
        if token in keywords:
            used.add(token)
            if _keyword_takes_value(token, kinds):
                awaiting = token
            continue
        positional += 1

    return _StatementSlot(name, keywords, awaiting, positional, used)


def _statement_argument_items(
        index: ProjectIndex,
        doc: workspace.TextDocument,
        pos: lsp.Position,
) -> list[lsp.CompletionItem]:
    """What may be written at this point of a statement.

    The offer depends on where the cursor sits: a positional slot takes the
    members of that slot's store, the slot after a keyword takes whatever
    that keyword expects, and anywhere else takes the keywords not yet
    used. A keyword declared to take an expression has nothing to offer,
    which is the honest answer rather than every value in the project."""
    slot = _statement_slot(doc, pos)
    if slot is None:
        return []

    name = slot.name
    first_word = name.split()[0]

    if slot.awaiting is not None:
        takes = _keyword_value_kinds(name).get(slot.awaiting)
        store = entry_store(index, takes) if isinstance(takes, dict) else None
        if store:
            return _store_items(index, store, f"{store} — {name} {slot.awaiting}")
        # A value of an ordinary type cannot be enumerated.
        return []

    declared = declared_positional(name)
    if slot.positional < (len(declared) or 1):
        if declared and slot.positional < len(declared):
            entry = declared[slot.positional]
            store = entry_store(index, entry)
            if store:
                role = entry.get("name") or "argument"
                return _store_items(index, store, f"{store} — {name} {role}")
            return []
        return [
            lsp.CompletionItem(
                label=member,
                kind=lsp.CompletionItemKind.Value,
                detail=description,
                sort_text="0" + member,
            )
            for member, description in _statement_argument_values(index, first_word)
        ]

    return [
        lsp.CompletionItem(
            label=keyword,
            kind=lsp.CompletionItemKind.Keyword,
            detail=f"{first_word} {takes}".strip() or f"{first_word} argument",
            sort_text="1" + keyword,
        )
        for keyword, takes in slot.keywords.items()
        if keyword not in slot.used
    ]


def _takes_type(takes: Any) -> str:
    if isinstance(takes, dict):
        return str(takes.get("type") or takes.get("store") or "value")
    return str(takes) if takes else "value"


def _takes_doc(takes: Any) -> str | None:
    if isinstance(takes, dict) and takes.get("doc"):
        return str(takes["doc"])
    return None


def _statement_signature_help(doc: workspace.TextDocument, pos: lsp.Position) -> lsp.SignatureHelp | None:
    """Describe the statement being written and which argument is active.

    A creator-defined statement has no call syntax for the editor to read,
    so the shape shown here is built from the statement's declaration, or
    from what could be recovered about it."""
    slot = _statement_slot(doc, pos)
    if slot is None:
        return None

    name = slot.name
    kinds = _keyword_value_kinds(name)

    # (text, documentation) in the order they may be written.
    parameters: list[tuple[str, str | None]] = []
    keyword_index: dict[str, int] = {}

    for entry in declared_positional(name) or [{"name": "argument"}]:
        text = str(entry.get("name") or "argument")
        kind = entry.get("type") or entry.get("store")
        if kind:
            text = f"{text}: {kind}"
        parameters.append((text, entry.get("doc") or None))

    positional_count = len(parameters)

    for keyword in slot.keywords:
        takes = kinds.get(keyword, slot.keywords[keyword])
        kind = _takes_type(takes)
        text = keyword if kind == "flag" else f"{keyword} {kind}"
        keyword_index[keyword] = len(parameters)
        parameters.append((text, _takes_doc(takes)))

    if not parameters:
        return None

    label = name
    infos: list[lsp.ParameterInformation] = []
    for text, documentation in parameters:
        start = len(label) + 1
        label = f"{label} {text}"
        infos.append(lsp.ParameterInformation(
            label=(start, len(label)),
            documentation=documentation,
        ))

    if slot.awaiting is not None:
        active = keyword_index.get(slot.awaiting, 0)
    elif slot.positional < positional_count:
        active = slot.positional
    else:
        # Between arguments: a keyword may come next, so nothing is active.
        active = None

    summary = (statement_signature(name) or {}).get("summary") or None

    return lsp.SignatureHelp(
        signatures=[lsp.SignatureInformation(
            label=label,
            documentation=summary,
            parameters=infos,
        )],
        active_signature=0,
        active_parameter=active,
    )


def _custom_statement_words(index: ProjectIndex) -> set[str]:
    """First words of the registered statements. The names scraped from the
    source cover the window before the ``python early`` blocks have run and
    filled the registry."""
    return {key[0] for key in _registered_statements()} | index.custom_statement_words


def _statement_completions(index: ProjectIndex) -> list[lsp.CompletionItem]:
    """Completions for statement position. Creator-defined statements sort
    ahead of the engine's own, being the ones a project just taught itself."""
    names = {" ".join(key) for key in _registered_statements()}
    names.update(index.custom_statements)

    items: list[lsp.CompletionItem] = []
    for name in names:
        creator_defined = name.split()[0] not in RENPY_STATEMENTS
        items.append(lsp.CompletionItem(
            label=name,
            kind=lsp.CompletionItemKind.Keyword,
            detail="creator-defined statement" if creator_defined else "statement",
            sort_text=("0" if creator_defined else "1") + name,
        ))

    return items


def _at_statement_position(doc: workspace.TextDocument, pos: lsp.Position) -> bool:
    """True while the first word of a line is being typed, the only place a
    statement name can appear."""
    try:
        line = doc.lines[pos.line]
    except IndexError:
        return False

    before = line[:pos.character].lstrip()
    return " " not in before.rstrip() and not before.endswith(" ")


def _enrich_token(tok: SemanticToken, index: ProjectIndex, lines: list[str], custom_words: set[str]) -> SemanticToken:
    if tok.token_type != TokenType.VARIABLE:
        return tok

    try:
        line = lines[tok.line]
        word = line[tok.col:tok.col + tok.length]
    except (IndexError, AttributeError):
        return tok

    if not word or not word[0].isalpha() and word[0] != "_":
        return tok

    if word in index.labels:
        return SemanticToken(tok.line, tok.col, tok.length, TokenType.LABEL, tok.modifiers)
    if word in index.transforms:
        return SemanticToken(tok.line, tok.col, tok.length, TokenType.TYPE, tok.modifiers)
    if word in index.images or word.lower() in index.auto_images:
        return SemanticToken(tok.line, tok.col, tok.length, TokenType.ENUM, tok.modifiers)
    if word in index.screens:
        return SemanticToken(tok.line, tok.col, tok.length, TokenType.CLASS, tok.modifiers)
    if word in custom_words and not line[:tok.col].strip():
        # Statement position and registered at runtime: a keyword the
        # grammar leaves unstyled.
        return SemanticToken(tok.line, tok.col, tok.length, TokenType.KEYWORD, tok.modifiers)

    return tok


# The token types the server sends to the client. Everything else —
# keywords, strings, numbers, comments, plain identifiers — is the
# TextMate grammar's territory; the semantic layer only contributes
# classifications that need the project index or the live statement
# registry, the way mainstream language servers layer over grammars.
_EMITTED_TOKEN_TYPES = frozenset({
    TokenType.LABEL,
    TokenType.TYPE,
    TokenType.ENUM,
    TokenType.CLASS,
})


def _tokens_to_lsp(tokens: list[SemanticToken], index: ProjectIndex, source: str) -> list[int]:
    lines = source.split("\n")
    custom_words = _custom_statement_words(index) - RENPY_STATEMENTS
    enriched = []
    for tok in tokens:
        upgraded = _enrich_token(tok, index, lines, custom_words)
        if upgraded.token_type in _EMITTED_TOKEN_TYPES:
            enriched.append(upgraded)
        elif upgraded.token_type == TokenType.KEYWORD and tok.token_type == TokenType.VARIABLE:
            # Only keywords the enrichment discovered (custom statements);
            # static keywords stay with the grammar.
            enriched.append(upgraded)
    enriched.sort(key=lambda t: (t.line, t.col))

    data: list[int] = []
    prev_line = 0
    prev_col = 0

    for tok in enriched:
        if tok.length <= 0:
            continue
        delta_line = tok.line - prev_line
        delta_col = tok.col - prev_col if delta_line == 0 else tok.col
        data.extend([delta_line, delta_col, tok.length, int(tok.token_type), tok.modifiers])
        prev_line = tok.line
        prev_col = tok.col

    return data


def _parse_errors_to_diagnostics(errors: list[str]) -> list[lsp.Diagnostic]:
    diags: list[lsp.Diagnostic] = []
    for msg in errors:
        m = re.search(r"line (\d+)", msg)
        line = int(m.group(1)) - 1 if m else 0
        short = msg.split("\n")[0]
        diags.append(lsp.Diagnostic(
            range=lsp.Range(
                start=lsp.Position(line=max(0, line), character=0),
                end=lsp.Position(line=max(0, line), character=1000),
            ),
            message=short,
            severity=lsp.DiagnosticSeverity.Error,
            source="renpy",
        ))
    return diags


def _lint_warnings_to_diagnostics(warnings: list[tuple[int, str]]) -> list[lsp.Diagnostic]:
    return [
        lsp.Diagnostic(
            range=lsp.Range(
                start=lsp.Position(line=max(0, line - 1), character=0),
                end=lsp.Position(line=max(0, line - 1), character=1000),
            ),
            message=message,
            severity=lsp.DiagnosticSeverity.Warning,
            source="renpy-lint",
        )
        for line, message in warnings
    ]


def _audit_assets(project: Project) -> dict:
    project.refresh_media()
    index = project.index
    media_files = index.media_files
    auto_images = index.auto_images
    audio_names = index.audio_names
    files_sans_ext = {os.path.splitext(rel)[0]: rel for rel in media_files}

    image_tags = {name.split(" ")[0] for name in index.images}
    image_tags.update(name.split(" ")[0] for name in auto_images)

    missing: list[dict] = []
    seen_missing: set[tuple[str, str, int]] = set()
    used_files: set[str] = set()
    used_image_names: set[str] = set()

    def report_missing(name: str, ref_file: str, lineno: int) -> None:
        key = (name, ref_file, lineno)
        if key not in seen_missing:
            seen_missing.add(key)
            missing.append({"asset": name, "file": ref_file, "line": lineno})

    def resolve_file(name: str) -> str | None:
        """Resolve a file reference the way the loader does: as given,
        then under the directory hints (images/, audio/, fonts/) the
        engine passes for each asset class."""
        if name in media_files:
            return name
        for prefix in ("images/", "audio/", "fonts/"):
            if prefix + name in media_files:
                return prefix + name
        base = os.path.splitext(name)[0]
        return files_sans_ext.get(base)

    for name, ref_file, lineno, kind in index.asset_refs:
        # The engine's own references (common/) are not the game's to
        # fix, and dynamic expressions or color literals captured from
        # statements aren't files at all.
        if ref_file.startswith("common/"):
            continue
        if name.startswith("#") or any(ch in name for ch in "()[]{}\"'"):
            continue
        if kind == "image":
            lowered = name.lower()
            if name in index.images or lowered in auto_images:
                if lowered in auto_images:
                    used_files.add(auto_images[lowered])
                used_image_names.add(lowered)
            elif name.split(" ")[0] in image_tags:
                # An attribute combination on a known tag; resolving the
                # exact variant needs runtime information, so the whole
                # tag counts as used.
                used_image_names.add(name.split(" ")[0])
            else:
                report_missing(name, ref_file, lineno)
        elif kind == "audio":
            lowered = name.lower()
            if lowered in audio_names:
                used_files.add(audio_names[lowered])
            else:
                report_missing(name, ref_file, lineno)
        else:
            resolved = resolve_file(name)
            if resolved is not None:
                used_files.add(resolved)
            elif name not in index.common_media_files:
                report_missing(name, ref_file, lineno)

    unused: list[str] = []
    for rel in sorted(media_files):
        if rel in used_files:
            continue
        if rel.startswith(("gui/", "000", "_")):
            continue
        # Build-system assets (launcher icons, presplash) are consumed
        # outside the script.
        base_name = os.path.basename(rel)
        if base_name.startswith(("android-", "icon.", "presplash", "web-")):
            continue
        auto = _auto_asset_name(rel)
        if rel.startswith(_IMAGE_DIR_PREFIX) and (auto in used_image_names or auto.split(" ")[0] in used_image_names):
            continue
        unused.append(rel)

    return {
        "missingCount": len(missing),
        "missing": missing[:50],
        "unusedCount": len(unused),
        "unused": unused[:50],
        "totalReferenced": len(index.asset_refs),
        "totalExisting": len(media_files),
    }


def _project_validation_result(index: ProjectIndex) -> dict:
    errors = [
        {"file": rel, "message": message}
        for rel, file_errors in index.parse_errors.items()
        for message in file_errors
    ]
    return {
        "errorCount": len(errors),
        "errors": errors[:100],
        "fileCount": len(index.files),
        "symbolCount": len(index.all_names()),
    }


def _symbol_to_completion(sym: Symbol) -> lsp.CompletionItem:
    kind_map = {
        "label": lsp.CompletionItemKind.Reference,
        "screen": lsp.CompletionItemKind.Class,
        "transform": lsp.CompletionItemKind.Struct,
        "image": lsp.CompletionItemKind.Enum,
        "define": lsp.CompletionItemKind.Variable,
        "default": lsp.CompletionItemKind.Variable,
        "character": lsp.CompletionItemKind.Value,
        "style": lsp.CompletionItemKind.Property,
        "testcase": lsp.CompletionItemKind.Module,
    }
    return lsp.CompletionItem(
        label=sym.name,
        kind=kind_map.get(sym.kind, lsp.CompletionItemKind.Text),
        detail=f"{sym.kind} — {sym.filename}:{sym.linenumber}",
        documentation=sym.detail or None,
    )


_ATL_PROPERTIES = [
    "xpos", "ypos", "pos", "xanchor", "yanchor", "anchor", "xalign", "yalign", "align",
    "xoffset", "yoffset", "offset", "xcenter", "ycenter", "xzoom", "yzoom", "zoom",
    "rotate", "rotate_pad", "crop", "corner1", "corner2", "size", "alpha", "additive",
    "around", "xaround", "yaround", "xsize", "ysize", "xpad", "ypad", "pad",
    "xtile", "ytile", "matrixcolor", "matrixtransform", "blur", "mesh", "shader",
    "uniform", "xpan", "ypan", "delay", "events", "xmargin", "ymargin", "margin",
    "xmaximum", "ymaximum", "maximum", "xminimum", "yminimum", "minimum",
    "xfill", "yfill", "fill", "xspacing", "yspacing", "spacing", "subpixel",
    "transform_anchor", "perspective", "texture", "child", "children",
    "orientation", "xrotate", "yrotate", "zrotate", "zpos", "zzoom",
    "nearest", "fit", "fps", "crop_relative", "show_cancels_hide",
    "gl_anisotropic", "gl_blend_func", "gl_color_mask", "gl_cull_face",
    "gl_depth", "gl_drawable_resolution", "gl_mipmap", "gl_pixel_perfect",
    "gl_texture_scaling", "gl_texture_wrap",
]

_SCREEN_PROPERTIES = [
    "xpos", "ypos", "pos", "xanchor", "yanchor", "anchor", "xalign", "yalign", "align",
    "xoffset", "yoffset", "offset", "xsize", "ysize", "xmaximum", "ymaximum",
    "xminimum", "yminimum", "xfill", "yfill", "xmargin", "ymargin", "xpadding", "ypadding",
    "background", "foreground", "spacing", "first_spacing", "line_spacing",
    "font", "size", "bold", "italics", "underline", "strikethrough", "color",
    "outlines", "outline_scaling", "kerning", "language", "textalign", "antialias",
    "vertical", "hinting", "hinting_mode", "mipmap", "slow_cps", "slow_abortable",
    "adjust_spacing", "layout", "subtitle_width", "line_leading", "first_indent",
    "rest_indent", "hyperlink_functions", "rubysize", "ruby_style", "ruby_yoffset",
    "box_layout", "box_wrap", "box_wrap_spacing", "box_reverse", "order_reverse",
    "modal", "focus", "default_focus", "sensitive", "selected", "action",
    "hover_sound", "activate_sound", "alternate_action", "tooltip", "style",
    "style_group", "style_prefix", "style_suffix", "at", "zorder", "transform",
    "clipping", "xclipping", "yclipping", "drag", "draggable", "droppable",
    "drag_name", "drag_handle", "drag_joined", "drag_raise", "dragged", "dropped",
    "drop_allowable", "drag_group", "drag_momentum", "mouse_drop", "unscrollable",
    "edgescroll", "arrowkeys", "pagekeys", "scrollbars", "side_xpos", "side_ypos",
    "side_xalign", "side_yalign", "side_spacing", "caret", "caret_blink",
    "caret_offset", "updates", "pixel_width", "enable_outlines", "text_pixel_width",
    "keyboard_focus", "key_events", "fullsize", "alt", "properties",
    "idle", "hover", "selected_idle", "selected_hover", "insensitive",
    "selected_insensitive", "idle_background", "hover_background",
    "selected_background", "insensitive_background", "idle_color", "hover_color",
    "selected_color", "insensitive_color", "idle_foreground", "hover_foreground",
    "selected_foreground", "insensitive_foreground", "left_bar", "right_bar",
    "top_bar", "bottom_bar", "thumb", "thumb_shadow", "thumb_offset",
    "left_gutter", "right_gutter", "top_gutter", "bottom_gutter",
    "bar_invert", "bar_resizing", "bar_vertical", "value", "range",
    "changed", "hovered", "unhovered", "keysym", "dismiss_keysym",
]


def _atl_property_completions() -> list[lsp.CompletionItem]:
    return [
        lsp.CompletionItem(
            label=name,
            kind=lsp.CompletionItemKind.Property,
            detail="ATL property",
        )
        for name in _ATL_PROPERTIES
    ]


def _screen_property_completions() -> list[lsp.CompletionItem]:
    return [
        lsp.CompletionItem(
            label=name,
            kind=lsp.CompletionItemKind.Property,
            detail="Screen property",
        )
        for name in _SCREEN_PROPERTIES
    ]


_SCREEN_DISPLAYABLES: dict[str, str] = {
    "vbox": "vbox:\n    $0",
    "hbox": "hbox:\n    $0",
    "fixed": "fixed:\n    $0",
    "grid": "grid ${1:cols} ${2:rows}:\n    $0",
    "frame": "frame:\n    $0",
    "window": "window:\n    $0",
    "text": 'text "${1:Hello}":\n    $0',
    "textbutton": 'textbutton "${1:Click}":\n    action $0',
    "button": "button:\n    action $0",
    "imagebutton": 'imagebutton:\n    idle "${1:idle.png}"\n    hover "${2:hover.png}"\n    action $0',
    "input": "input:\n    value $0",
    "bar": "bar:\n    value $0\n    range ${1:100}",
    "vbar": "vbar:\n    value $0\n    range ${1:100}",
    "viewport": "viewport:\n    $0",
    "imagemap": 'imagemap:\n    ground "${1:ground.png}"\n    hover "${2:hover.png}"\n    $0',
    "hotspot": "hotspot ($1, $2, $3, $4):\n    action $0",
    "hotbar": "hotbar ($1, $2, $3, $4):\n    value $0",
    "add": 'add "${1:image.png}"',
    "null": "null width $1 height $2",
    "timer": "timer ${1:1.0} action $0",
    "key": 'key "${1:K_ESCAPE}" action $0',
    "use": "use ${1:screen_name}",
    "for": "for $1 in $2:\n    $0",
    "if": "if $1:\n    $0",
    "elif": "elif $1:\n    $0",
    "else": "else:\n    $0",
    "default": "default $1 = $0",
    "python": "python:\n    $0",
    "has": "has $0",
    "drag": "drag:\n    $0",
    "draggroup": "draggroup:\n    $0",
    "mousearea": "mousearea:\n    $0",
    "side": "side:\n    $0",
    "label": 'label "${1:Text}"',
}


def _screen_displayable_completions() -> list[lsp.CompletionItem]:
    items = []
    for name, snippet in _SCREEN_DISPLAYABLES.items():
        items.append(lsp.CompletionItem(
            label=name,
            kind=lsp.CompletionItemKind.Snippet,
            detail="Screen displayable",
            insert_text=snippet,
            insert_text_format=lsp.InsertTextFormat.Snippet,
        ))
    return items


def _style_property_completions() -> list[lsp.CompletionItem]:
    style_keywords = ["take", "del", "clear", "variant", "is"]
    items = [
        lsp.CompletionItem(
            label=name,
            kind=lsp.CompletionItemKind.Keyword,
            detail="Style keyword",
        )
        for name in style_keywords
    ]
    items.extend(
        lsp.CompletionItem(
            label=name,
            kind=lsp.CompletionItemKind.Property,
            detail="Style property",
        )
        for name in _SCREEN_PROPERTIES
    )
    return items


_ATL_WARPERS = [
    "linear", "ease", "easein", "easeout", "easeinout",
    "easeout_quad", "easein_quad", "ease_quad",
    "easeout_cubic", "easein_cubic", "ease_cubic",
    "easeout_quart", "easein_quart", "ease_quart",
    "easeout_quint", "easein_quint", "ease_quint",
    "easeout_expo", "easein_expo", "ease_expo",
    "easeout_circ", "easein_circ", "ease_circ",
    "easeout_back", "easein_back", "ease_back",
    "easein_elastic", "easeout_elastic", "ease_elastic",
    "easein_bounce", "easeout_bounce", "ease_bounce",
    "pause", "warp",
]


def _atl_warper_completions() -> list[lsp.CompletionItem]:
    return [
        lsp.CompletionItem(
            label=name,
            kind=lsp.CompletionItemKind.Function,
            detail="ATL warper",
        )
        for name in _ATL_WARPERS
    ]


def _get_completion_context(
        doc: workspace.TextDocument,
        pos: lsp.Position,
        statement_words: frozenset[str] | set[str] = frozenset(),
) -> str | None:
    try:
        line = doc.lines[pos.line]
    except IndexError:
        return None

    text_before = line[:pos.character].lstrip()

    if text_before.startswith(("jump ", "call ")):
        return "label"
    if text_before.startswith(("show ", "scene ", "hide ")):
        return "image"
    if text_before.startswith(("play ", "queue ", "voice ")):
        return "audio"
    if text_before.startswith("use "):
        return "screen"
    if text_before.startswith(("at ", "with ")):
        return "transform"
    if text_before.startswith(("transform ", "style ")):
        return None

    indent = len(line) - len(line.lstrip(" "))
    if indent > 0:
        block_context = _detect_block_context(doc, pos.line, indent)
        if block_context == "atl":
            if _is_atl_warper_position(line, pos.character):
                return "atl_warper"
            return "atl_property"
        if block_context == "screen":
            if _is_screen_displayable_position(line, pos.character):
                return "screen_displayable"
            return "screen_property"
        if block_context == "style":
            return "style_property"

    parts = text_before.split()

    # Past the name of a statement, the only thing that can be offered is
    # what that statement's own parser accepts.
    if parts and parts[0] in statement_words and (len(parts) > 1 or text_before.endswith(" ")):
        return "statement_argument"

    if len(parts) == 1 and not text_before.endswith(" "):
        return "character"

    return None


def _is_screen_displayable_position(line: str, col: int) -> bool:
    """Determine if cursor is at a position where a displayable name is expected."""
    text_before = line[:col].lstrip()
    if not text_before:
        return True
    parts = text_before.split()
    if len(parts) == 1 and text_before.endswith(" "):
        return False
    return len(parts) >= 1 and not text_before.endswith(" ")


def _is_atl_warper_position(line: str, col: int) -> bool:
    """Determine if cursor is at a position where an ATL warper name is expected (after a duration)."""
    text_before = line[:col].lstrip()
    if not text_before:
        return False
    parts = text_before.split()
    if not parts:
        return False
    last = parts[-1]
    return bool(text_before.endswith(" ") and last and (last[0].isdigit() or last[0] == "."))


def _detect_block_context(doc: workspace.TextDocument, line_idx: int, current_indent: int) -> str | None:
    """Walk backwards to find the enclosing block header."""
    for i in range(line_idx - 1, max(line_idx - 50, -1), -1):
        try:
            prev_line = doc.lines[i]
        except IndexError:
            continue
        if not prev_line.strip():
            continue
        prev_indent = len(prev_line) - len(prev_line.lstrip(" "))
        if prev_indent < current_indent:
            stripped = prev_line.strip()
            if stripped.startswith(("transform ", "show ", "scene ", "hide ")):
                return "atl"
            if stripped.endswith(":") and any(
                stripped.startswith(kw) for kw in ("transform", "show", "scene", "hide", "camera")
            ):
                return "atl"
            if stripped.startswith("screen "):
                return "screen"
            if stripped.endswith(":") and stripped.startswith("screen"):
                return "screen"
            if stripped.startswith("style "):
                return "style"
            if stripped.endswith(":") and stripped.startswith("style"):
                return "style"
            if stripped.startswith(("init ", "init python")):
                return "init"
            if prev_indent == 0:
                return None
            current_indent = prev_indent
    return None


def _word_at(doc: workspace.TextDocument, pos: lsp.Position) -> str | None:
    try:
        line = doc.lines[pos.line]
    except IndexError:
        return None

    start = pos.character
    end = pos.character

    while start > 0 and (line[start - 1].isalnum() or line[start - 1] in "_."):
        start -= 1
    while end < len(line) and (line[end].isalnum() or line[end] in "_."):
        end += 1

    if start == end:
        return None
    return line[start:end]


def _multi_word_at(doc: workspace.TextDocument, pos: lsp.Position) -> str | None:
    """Extract a multi-word name (e.g. 'bg room') around the cursor position."""
    try:
        line = doc.lines[pos.line]
    except IndexError:
        return None

    start = pos.character
    end = pos.character

    while start > 0 and (line[start - 1].isalnum() or line[start - 1] in "_. "):
        start -= 1
    while end < len(line) and (line[end].isalnum() or line[end] in "_. "):
        end += 1

    candidate = line[start:end].strip()
    if " " not in candidate:
        return None
    return candidate


def _stmts_to_symbols(stmts: list[Any]) -> list[lsp.DocumentSymbol]:
    result: list[lsp.DocumentSymbol] = []

    kind_map = {
        "Label": lsp.SymbolKind.Function,
        "Screen": lsp.SymbolKind.Class,
        "Transform": lsp.SymbolKind.Struct,
        "Image": lsp.SymbolKind.Enum,
        "Define": lsp.SymbolKind.Variable,
        "Default": lsp.SymbolKind.Variable,
        "Style": lsp.SymbolKind.Property,
        "Menu": lsp.SymbolKind.Enum,
        "Init": lsp.SymbolKind.Namespace,
        "Testcase": lsp.SymbolKind.Module,
    }

    for node in stmts:
        cls_name = type(node).__name__
        name = getattr(node, "name", None) or getattr(node, "varname", None) or getattr(node, "style_name", None)

        if cls_name == "Label" and isinstance(name, str) and name.startswith("_call_"):
            # Synthetic return-site labels from ``call ... from`` clauses.
            name = None

        if cls_name == "Image":
            imgname = getattr(node, "imgname", None)
            if imgname:
                name = " ".join(imgname) if isinstance(imgname, tuple) else str(imgname)

        if cls_name == "Screen":
            screen = getattr(node, "screen", None)
            if screen:
                name = getattr(screen, "name", name)

        if cls_name not in kind_map or not isinstance(name, str):
            name = None

        if not name:
            pass
        else:
            line = max(0, node.linenumber - 1)
            # The full range must contain the selection range, or clients
            # reject the whole symbol response.
            name_range = lsp.Range(
                start=lsp.Position(line=line, character=0),
                end=lsp.Position(line=line, character=len(str(name))),
            )
            result.append(lsp.DocumentSymbol(
                name=str(name),
                kind=kind_map.get(cls_name, lsp.SymbolKind.Object),
                range=name_range,
                selection_range=name_range,
            ))

        for block in child_blocks(node):
            result.extend(_stmts_to_symbols(block))

    return result


class RenpyLanguageServer(LanguageServer):
    def __init__(self) -> None:
        super().__init__(
            "renpy-lsp",
            "v0.1.0",
            text_document_sync_kind=lsp.TextDocumentSyncKind.Incremental,
        )
        self.project: Project | None = None
        self.renpy_base_hint: str | None = None


def create_server() -> RenpyLanguageServer:
    ls = RenpyLanguageServer()

    @ls.feature(lsp.INITIALIZE)
    def on_initialize(params: lsp.InitializeParams) -> None:
        options = params.initialization_options
        if isinstance(options, dict):
            renpy_base = options.get("renpyBase")
            if isinstance(renpy_base, str) and os.path.isdir(os.path.join(renpy_base, "renpy")):
                ls.renpy_base_hint = renpy_base

    @ls.feature(lsp.INITIALIZED)
    def on_initialized(params: lsp.InitializedParams) -> None:
        global _project
        _scan_done.clear()

        root_uri = None
        if ls.workspace and ls.workspace.folders:
            # Prefer the folder that looks like a Ren'Py project (has game/)
            for folder in ls.workspace.folders.values():
                folder_path = uris.to_fs_path(folder.uri)
                if os.path.isdir(os.path.join(folder_path, "game")):
                    root_uri = folder.uri
                    break
            # Fall back to first folder
            if root_uri is None:
                for folder in ls.workspace.folders.values():
                    root_uri = folder.uri
                    break

        if root_uri is None and ls.workspace:
            root_uri = ls.workspace.root_uri

        if root_uri:
            root_path = uris.to_fs_path(root_uri)
        else:
            root_path = os.getcwd()

        renpy_base, gamedir = _resolve_gamedir(root_path)
        # The launcher exports the SDK path; it outranks workspace-derived
        # guesses, which would otherwise pick up a game's shipped runtime.
        env_base = os.environ.get("RENPY_LSP_RENPY_BASE")
        if ls.renpy_base_hint:
            renpy_base = ls.renpy_base_hint
        elif env_base and os.path.isdir(os.path.join(env_base, "renpy")):
            renpy_base = env_base
        _project = Project(renpy_base, gamedir)
        ls.project = _project

        _project.ensure_bootstrap()
        _project._try_load_cache()
        # Media needs no parser, so the listing is available immediately,
        # even while the background scan is still running.
        _project.refresh_media()
        # Likewise the creator-defined statement names, which are a plain
        # source scan: they decide how the first paint of a file is styled.
        _project.prescan_statements()

        def scan_project() -> None:
            try:
                project = _project
                if project is not None:
                    rebuilt = Project(project.renpy_base, project.gamedir)
                    rebuilt.scan_all()
                    project.index = rebuilt.index
                    _publish_workspace_diagnostics(ls, project)
                    # The cache-backed index answered early requests
                    # without ASTs; lenses, tokens, and hints computed
                    # from it need a client-side refresh now.
                    for refresh in (
                        ls.workspace_code_lens_refresh,
                        ls.workspace_semantic_tokens_refresh,
                        ls.workspace_inlay_hint_refresh,
                    ):
                        try:
                            refresh(None)
                        except Exception:  # noqa: BLE001, S112 - client may not support the request
                            continue
            except Exception as e:  # noqa: BLE001 - keep the server alive after scanner failures
                import sys
                print(f"Ren'Py LSP: scan failed: {e}", file=sys.stderr)
            finally:
                _scan_done.set()

        threading.Thread(target=scan_project, name="renpy-lsp-scan", daemon=True).start()

    @ls.feature(
        lsp.TEXT_DOCUMENT_SEMANTIC_TOKENS_FULL,
        lsp.SemanticTokensRegistrationOptions(
            document_selector=[lsp.TextDocumentFilterLanguage(language="renpy")],
            legend=lsp.SemanticTokensLegend(
                token_types=TOKEN_TYPE_NAMES,
                token_modifiers=TOKEN_MODIFIER_NAMES,
            ),
            full=lsp.SemanticTokensFullDelta(delta=True),
        ),
    )
    def on_semantic_tokens(params: lsp.SemanticTokensParams) -> lsp.SemanticTokens:
        project = _project_or_none()
        doc = ls.workspace.get_text_document(params.text_document.uri)
        uri = params.text_document.uri
        version = doc.version

        cached = _token_cache.get(uri)
        if cached and cached[0] == version:
            return lsp.SemanticTokens(data=cached[1])

        tokens = tokenize(doc.source)
        data = _tokens_to_lsp(tokens, project.index if project else ProjectIndex(), doc.source)
        _token_cache[uri] = (version, data)
        return lsp.SemanticTokens(data=data)

    @ls.feature(lsp.TEXT_DOCUMENT_SEMANTIC_TOKENS_FULL_DELTA)
    def on_semantic_tokens_delta(params: lsp.SemanticTokensDeltaParams) -> lsp.SemanticTokensDelta | lsp.SemanticTokens | None:
        project = _project_or_none()
        doc = ls.workspace.get_text_document(params.text_document.uri)
        uri = params.text_document.uri
        version = doc.version

        tokens = tokenize(doc.source)
        new_data = _tokens_to_lsp(tokens, project.index if project else ProjectIndex(), doc.source)

        cached = _token_cache.get(uri)
        old_data = cached[1] if cached else []
        _token_cache[uri] = (version, new_data)

        if not old_data:
            return lsp.SemanticTokens(data=new_data)

        edits = _compute_token_delta(old_data, new_data)
        if edits is None:
            return lsp.SemanticTokens(data=new_data)

        return lsp.SemanticTokensDelta(edits=edits)

    @ls.command("renpy.lsp.validateProject")
    def on_validate_project() -> dict:
        project = _project_or_none()
        if project is None:
            return {"errorCount": 0, "errors": [], "fileCount": 0, "symbolCount": 0}
        return _project_validation_result(project.index)

    @ls.command("renpy.lsp.checkTranslations")
    def on_check_translations() -> dict:
        project = _project_or_none()
        if project is None:
            return {"languages": [], "totalStrings": 0, "results": {}}
        index = project.index
        all_ids = {identifier.replace(".", "_") for identifier in index.translatable_strings}
        languages = list(index.translate_blocks.keys())
        results = {}
        for lang in languages:
            translated_ids = {identifier.replace(".", "_") for identifier in index.translate_blocks[lang]}
            missing = all_ids - translated_ids
            results[lang] = {
                "total": len(all_ids),
                "translated": len(translated_ids),
                "missing": len(missing),
                "missingIds": sorted(missing)[:50],
            }
        return {
            "languages": languages,
            "totalStrings": len(all_ids),
            "results": results,
        }

    @ls.command("renpy.lsp.auditAssets")
    def on_audit_assets() -> dict:
        project = _project_or_none()
        if project is None:
            return {
                "missingCount": 0,
                "missing": [],
                "unusedCount": 0,
                "unused": [],
                "totalReferenced": 0,
                "totalExisting": 0,
            }
        return _audit_assets(project)

    @ls.command("renpy.lsp.getDialogueGraph")
    def on_get_dialogue_graph() -> dict:
        project = _project_or_none()
        if project is None:
            return {"nodes": [], "edges": []}
        index = project.index

        nodes = []
        for name, sym in index.labels.items():
            nodes.append({"id": name, "file": sym.filename, "line": sym.linenumber})

        edges = []
        for rel, stmts in index.files.items():
            edges.extend(_extract_jumps(stmts, rel))

        return {"nodes": nodes, "edges": edges}

    @ls.command("renpy.lsp.getSymbols")
    def on_get_symbols() -> list[dict[str, str | int]]:
        project = _project_or_none()
        if project is None:
            return []

        result: list[dict[str, str | int]] = []
        for symbols in project.index.symbols.values():
            for sym in symbols:
                result.append(
                    {
                        "name": sym.name,
                        "kind": sym.kind,
                        "file": sym.filename,
                        "line": sym.linenumber,
                    }
                )
        return result

    @ls.feature(lsp.TEXT_DOCUMENT_DID_OPEN)
    def on_did_open(params: lsp.DidOpenTextDocumentParams) -> None:
        _refresh_diagnostics_nondestructive(ls, params.text_document.uri)

    @ls.feature(lsp.TEXT_DOCUMENT_DID_CLOSE)
    def on_did_close(params: lsp.DidCloseTextDocumentParams) -> None:
        _token_cache.pop(params.text_document.uri, None)

    @ls.feature(lsp.TEXT_DOCUMENT_DID_CHANGE)
    def on_did_change(params: lsp.DidChangeTextDocumentParams) -> None:
        _token_cache.pop(params.text_document.uri, None)
        _refresh_diagnostics_nondestructive(ls, params.text_document.uri)

    @ls.feature(lsp.TEXT_DOCUMENT_DID_SAVE)
    def on_did_save(params: lsp.DidSaveTextDocumentParams) -> None:
        if not _scan_done.is_set():
            return
        project = _project_or_none()
        if project is None:
            return
        path = uris.to_fs_path(params.text_document.uri)
        doc = ls.workspace.get_text_document(params.text_document.uri)
        project.reparse_file(path, doc.source)
        _refresh_diagnostics(ls, params.text_document.uri)

        for uri in ls.workspace.text_documents:
            if uri != params.text_document.uri:
                _refresh_diagnostics(ls, uri)

    @ls.feature(lsp.WORKSPACE_DID_CHANGE_WATCHED_FILES)
    def on_did_change_watched_files(params: lsp.DidChangeWatchedFilesParams) -> None:
        if not _scan_done.is_set():
            return
        project = _project_or_none()
        if project is None:
            return
        needs_rescan = False
        media_changed = False
        for change in params.changes:
            path = uris.to_fs_path(change.uri)
            if path.endswith((".rpy", ".rpym", "_ren.py")):
                if change.type in (lsp.FileChangeType.Created, lsp.FileChangeType.Deleted):
                    needs_rescan = True
                elif change.type == lsp.FileChangeType.Changed:
                    try:
                        with open(path, "r", encoding="utf-8") as f:
                            content = f.read()
                        project.reparse_file(path, content)
                    except OSError:
                        needs_rescan = True
            elif path.lower().endswith(_IMAGE_EXTENSIONS + _AUDIO_EXTENSIONS):
                media_changed = True

        if needs_rescan:
            project.scan_all()
        elif media_changed:
            project.refresh_media()

        for uri in ls.workspace.text_documents:
            _refresh_diagnostics(ls, uri)

    @ls.feature(
        lsp.TEXT_DOCUMENT_COMPLETION,
        lsp.CompletionOptions(trigger_characters=[".", " "]),
    )
    def on_completion(params: lsp.CompletionParams) -> list[lsp.CompletionItem]:
        project = _project_or_none()
        if project is None:
            return []
        doc = ls.workspace.get_text_document(params.text_document.uri)
        context = _get_completion_context(doc, params.position, _custom_statement_words(project.index))
        items: list[lsp.CompletionItem] = []

        if context == "label":
            for name, sym in project.index.labels.items():
                items.append(_symbol_to_completion(sym))
        elif context == "image":
            for name, sym in project.index.images.items():
                items.append(_symbol_to_completion(sym))
            for name, rel in project.index.auto_images.items():
                if name not in project.index.images:
                    items.append(lsp.CompletionItem(
                        label=name,
                        kind=lsp.CompletionItemKind.File,
                        detail=f"image — {rel}",
                    ))
        elif context == "audio":
            for name, rel in project.index.audio_names.items():
                items.append(lsp.CompletionItem(
                    label=name,
                    kind=lsp.CompletionItemKind.File,
                    detail=f"audio — {rel}",
                ))
        elif context == "screen":
            for name, sym in project.index.screens.items():
                items.append(_symbol_to_completion(sym))
        elif context == "transform":
            for name, sym in project.index.transforms.items():
                items.append(_symbol_to_completion(sym))
        elif context == "character":
            for name, sym in project.index.characters.items():
                items.append(_symbol_to_completion(sym))
        elif context == "atl_property":
            items.extend(_atl_property_completions())
        elif context == "atl_warper":
            items.extend(_atl_warper_completions())
        elif context == "screen_property":
            items.extend(_screen_property_completions())
        elif context == "screen_displayable":
            items.extend(_screen_displayable_completions())
        elif context == "style_property":
            items.extend(_style_property_completions())
        elif context == "statement_argument":
            items.extend(_statement_argument_items(project.index, doc, params.position))
        else:
            for name in project.index.all_names():
                sym = project.index.lookup(name)
                if sym:
                    items.append(_symbol_to_completion(sym))

        # A bare first word is either a statement or a character saying a
        # line, so both belong here. Block contexts have their own
        # vocabulary and never reach this.
        if context in (None, "character") and _at_statement_position(doc, params.position):
            items.extend(_statement_completions(project.index))

        return items

    @ls.feature(
        lsp.TEXT_DOCUMENT_SIGNATURE_HELP,
        lsp.SignatureHelpOptions(trigger_characters=[" "], retrigger_characters=[" "]),
    )
    def on_signature_help(params: lsp.SignatureHelpParams) -> lsp.SignatureHelp | None:
        if _project_or_none() is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        return _statement_signature_help(doc, params.position)

    @ls.feature(lsp.TEXT_DOCUMENT_DEFINITION)
    def on_definition(params: lsp.DefinitionParams) -> lsp.Location | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None

        sym = project.index.lookup(word)
        multi_word = None

        if not sym:
            multi_word = _multi_word_at(doc, params.position)
            if multi_word:
                sym = project.index.lookup(multi_word)

        if not sym:
            # Auto-defined names resolve to the media file itself.
            for candidate in (multi_word, word):
                if not candidate:
                    continue
                lowered = candidate.lower()
                media_rel = project.index.auto_images.get(lowered) or project.index.audio_names.get(lowered)
                if media_rel:
                    return lsp.Location(
                        uri=uris.from_fs_path(os.path.join(project.gamedir, media_rel)),
                        range=lsp.Range(
                            start=lsp.Position(line=0, character=0),
                            end=lsp.Position(line=0, character=0),
                        ),
                    )
            return None

        full = os.path.join(project.gamedir, sym.filename)
        if not os.path.exists(full):
            common = os.path.join(project.renpy_base, "renpy", "common")
            if sym.filename.startswith("common/"):
                full = os.path.join(common, sym.filename[len("common/"):])

        return lsp.Location(
            uri=uris.from_fs_path(full),
            range=lsp.Range(
                start=lsp.Position(line=max(0, sym.linenumber - 1), character=0),
                end=lsp.Position(line=max(0, sym.linenumber - 1), character=0),
            ),
        )

    @ls.feature(lsp.TEXT_DOCUMENT_HOVER)
    def on_hover(params: lsp.HoverParams) -> lsp.Hover | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None

        sym = project.index.lookup(word)
        if not sym:
            return None

        lines = [f"**{sym.kind}** `{sym.name}`", "", f"{sym.filename}:{sym.linenumber}"]
        if sym.detail:
            lines.extend(["", f"```renpy\n{sym.detail}\n```"])
            if sym.kind in ("character", "define") and "Character(" in sym.detail:
                char_name = _extract_character_name(sym.detail)
                if char_name:
                    lines.insert(1, f"*{char_name}*")

        return lsp.Hover(
            contents=lsp.MarkupContent(
                kind=lsp.MarkupKind.Markdown,
                value="\n".join(lines),
            ),
        )

    @ls.feature(lsp.TEXT_DOCUMENT_DOCUMENT_SYMBOL)
    def on_document_symbol(params: lsp.DocumentSymbolParams) -> list[lsp.DocumentSymbol]:
        project = _project_or_none()
        if project is None:
            return []
        path = uris.to_fs_path(params.text_document.uri)
        rel = project._elide(path)
        stmts = project.index.files.get(rel)
        if not stmts:
            return []
        return _stmts_to_symbols(stmts)

    @ls.feature(lsp.TEXT_DOCUMENT_SEMANTIC_TOKENS_RANGE)
    def on_semantic_tokens_range(params: lsp.SemanticTokensRangeParams) -> lsp.SemanticTokens:
        project = _project_or_none()
        doc = ls.workspace.get_text_document(params.text_document.uri)
        tokens = tokenize(doc.source)
        start_line = params.range.start.line
        end_line = params.range.end.line
        filtered = [t for t in tokens if start_line <= t.line <= end_line]
        base_line = start_line
        adjusted = [SemanticToken(t.line - base_line, t.col, t.length, t.token_type, t.modifiers) for t in filtered]
        data = _tokens_to_lsp(adjusted, project.index if project else ProjectIndex(), doc.source)
        return lsp.SemanticTokens(data=data)

    @ls.feature(lsp.TEXT_DOCUMENT_REFERENCES)
    def on_references(params: lsp.ReferenceParams) -> list[lsp.Location] | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None

        include_decl = bool(params.context and params.context.include_declaration)
        results = _ReferenceScanner(ls, project).locations(word, include_definitions=include_decl)
        return results if results else None

    @ls.feature(lsp.TEXT_DOCUMENT_FOLDING_RANGE)
    def on_folding_range(params: lsp.FoldingRangeParams) -> list[lsp.FoldingRange] | None:
        doc = ls.workspace.get_text_document(params.text_document.uri)
        return _compute_folding_ranges(doc.source)

    @ls.feature(lsp.WORKSPACE_SYMBOL)
    def on_workspace_symbol(params: lsp.WorkspaceSymbolParams) -> list[lsp.SymbolInformation] | None:
        project = _project_or_none()
        if project is None:
            return None
        query = params.query.lower()
        results: list[lsp.SymbolInformation] = []

        kind_map = {
            "label": lsp.SymbolKind.Function,
            "screen": lsp.SymbolKind.Class,
            "transform": lsp.SymbolKind.Struct,
            "image": lsp.SymbolKind.Enum,
            "define": lsp.SymbolKind.Variable,
            "default": lsp.SymbolKind.Variable,
            "character": lsp.SymbolKind.Variable,
            "style": lsp.SymbolKind.Property,
            "testcase": lsp.SymbolKind.Module,
        }

        for name in project.index.all_names():
            if query and query not in name.lower():
                continue
            sym = project.index.lookup(name)
            if not sym:
                continue

            full = os.path.join(project.gamedir, sym.filename)
            if not os.path.exists(full):
                common = os.path.join(project.renpy_base, "renpy", "common")
                if sym.filename.startswith("common/"):
                    full = os.path.join(common, sym.filename[len("common/"):])

            results.append(lsp.SymbolInformation(
                name=sym.name,
                kind=kind_map.get(sym.kind, lsp.SymbolKind.Object),
                location=lsp.Location(
                    uri=uris.from_fs_path(full),
                    range=lsp.Range(
                        start=lsp.Position(line=max(0, sym.linenumber - 1), character=0),
                        end=lsp.Position(line=max(0, sym.linenumber - 1), character=0),
                    ),
                ),
                container_name=sym.kind,
            ))

            if len(results) >= 200:
                break

        return results if results else None

    @ls.feature(lsp.TEXT_DOCUMENT_CODE_ACTION)
    def on_code_action(params: lsp.CodeActionParams) -> list[lsp.CodeAction] | None:
        actions: list[lsp.CodeAction] = []
        uri = params.text_document.uri

        for diag in params.context.diagnostics:
            if diag.source != "renpy":
                continue
            msg = diag.message
            if not msg.startswith("Undefined label '"):
                continue

            label_name = msg[len("Undefined label '"):-1]
            doc = ls.workspace.get_text_document(uri)
            line_count = len(doc.lines)

            new_text = f"\n\nlabel {label_name}:\n    return\n"
            edit = lsp.WorkspaceEdit(
                changes={
                    uri: [
                        lsp.TextEdit(
                            range=lsp.Range(
                                start=lsp.Position(line=line_count - 1, character=len(doc.lines[-1].rstrip("\n"))),
                                end=lsp.Position(line=line_count - 1, character=len(doc.lines[-1].rstrip("\n"))),
                            ),
                            new_text=new_text,
                        )
                    ]
                }
            )

            actions.append(lsp.CodeAction(
                title=f"Create label '{label_name}'",
                kind=lsp.CodeActionKind.QuickFix,
                diagnostics=[diag],
                edit=edit,
                is_preferred=True,
            ))

        sel = params.range
        if sel.start.line != sel.end.line or sel.start.character != sel.end.character:
            doc = ls.workspace.get_text_document(uri)
            extract_actions = _compute_extract_actions(doc, uri, sel)
            actions.extend(extract_actions)

        return actions if actions else None

    @ls.feature(
        lsp.TEXT_DOCUMENT_RENAME,
        lsp.RenameOptions(prepare_provider=False),
    )
    def on_rename(params: lsp.RenameParams) -> lsp.WorkspaceEdit | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None

        sym = project.index.lookup(word)
        if not sym:
            return None

        if sym.kind not in ("label", "screen", "transform", "define", "default", "character"):
            return None

        new_name = params.new_name
        changes: dict[str, list[lsp.TextEdit]] = {}

        for rel, stmts in project.index.files.items():
            hits = _find_all_name_positions_in_file(stmts, project.index, rel, word)
            if not hits:
                continue

            full = os.path.join(project.gamedir, rel)
            if not os.path.exists(full):
                common = os.path.join(project.renpy_base, "renpy", "common")
                if rel.startswith("common/"):
                    full = os.path.join(common, rel[len("common/"):])
                else:
                    continue

            uri = uris.from_fs_path(full)
            source = _source_for_file(ls, uri, full)
            if source is None:
                continue

            edits = [
                lsp.TextEdit(
                    range=lsp.Range(
                        start=lsp.Position(line=line, character=col),
                        end=lsp.Position(line=line, character=col + length),
                    ),
                    new_text=new_name,
                )
                for line, col, length in _token_occurrences(source, word, {hit[0] for hit in hits})
            ]

            if edits:
                changes[uri] = edits

        if not changes:
            return None

        return lsp.WorkspaceEdit(changes=changes)

    @ls.feature(lsp.TEXT_DOCUMENT_TYPE_DEFINITION)
    def on_type_definition(params: lsp.TypeDefinitionParams) -> lsp.Location | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None

        sym = project.index.lookup(word)
        if not sym:
            return None

        if sym.kind not in ("define", "default", "character"):
            return None

        type_name = _extract_type_from_detail(sym.detail)
        if not type_name:
            return None

        type_sym = project.index.lookup(type_name)
        if not type_sym:
            return None

        full = os.path.join(project.gamedir, type_sym.filename)
        if not os.path.exists(full):
            common = os.path.join(project.renpy_base, "renpy", "common")
            if type_sym.filename.startswith("common/"):
                full = os.path.join(common, type_sym.filename[len("common/"):])

        return lsp.Location(
            uri=uris.from_fs_path(full),
            range=lsp.Range(
                start=lsp.Position(line=max(0, type_sym.linenumber - 1), character=0),
                end=lsp.Position(line=max(0, type_sym.linenumber - 1), character=0),
            ),
        )

    @ls.feature(lsp.TEXT_DOCUMENT_DOCUMENT_LINK)
    def on_document_link(params: lsp.DocumentLinkParams) -> list[lsp.DocumentLink] | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        return _find_document_links(doc.source, project)

    @ls.feature(lsp.TEXT_DOCUMENT_INLAY_HINT)
    def on_inlay_hint(params: lsp.InlayHintParams) -> list[lsp.InlayHint] | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        return _compute_inlay_hints(doc.source, project, params.range)

    @ls.feature(lsp.TEXT_DOCUMENT_CODE_LENS)
    def on_code_lens(params: lsp.CodeLensParams) -> list[lsp.CodeLens] | None:
        project = _project_or_none()
        if project is None:
            return None
        path = uris.to_fs_path(params.text_document.uri)
        rel = project._elide(path)
        stmts = project.index.files.get(rel)
        if stmts is None:
            return None
        source = _source_for_file(ls, params.text_document.uri, path)
        scanner = _ReferenceScanner(ls, project)
        return _compute_code_lenses(stmts, project.index, scanner, params.text_document.uri, rel, source)

    @ls.feature(lsp.CODE_LENS_RESOLVE)
    def on_code_lens_resolve(lens: lsp.CodeLens) -> lsp.CodeLens:
        return lens

    @ls.feature(lsp.TEXT_DOCUMENT_PREPARE_CALL_HIERARCHY)
    def on_prepare_call_hierarchy(params: lsp.CallHierarchyPrepareParams) -> list[lsp.CallHierarchyItem] | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None
        sym = project.index.lookup(word)
        if not sym or sym.kind != "label":
            return None
        full = os.path.join(project.gamedir, sym.filename)
        return [lsp.CallHierarchyItem(
            name=sym.name,
            kind=lsp.SymbolKind.Function,
            uri=uris.from_fs_path(full),
            range=lsp.Range(
                start=lsp.Position(line=max(0, sym.linenumber - 1), character=0),
                end=lsp.Position(line=max(0, sym.linenumber - 1), character=len(sym.name)),
            ),
            selection_range=lsp.Range(
                start=lsp.Position(line=max(0, sym.linenumber - 1), character=0),
                end=lsp.Position(line=max(0, sym.linenumber - 1), character=len(sym.name)),
            ),
            detail=f"label {sym.name}",
        )]

    @ls.feature(lsp.CALL_HIERARCHY_INCOMING_CALLS)
    def on_incoming_calls(params: lsp.CallHierarchyIncomingCallsParams) -> list[lsp.CallHierarchyIncomingCall] | None:
        project = _project_or_none()
        if project is None:
            return None
        name = params.item.name
        results: list[lsp.CallHierarchyIncomingCall] = []

        for rel, stmts in project.index.files.items():
            callers = _find_callers_of_label(stmts, name)
            if not callers:
                continue
            full = os.path.join(project.gamedir, rel)
            if not os.path.exists(full):
                common = os.path.join(project.renpy_base, "renpy", "common")
                if rel.startswith("common/"):
                    full = os.path.join(common, rel[len("common/"):])
                else:
                    continue
            for caller_name, lineno in callers:
                results.append(lsp.CallHierarchyIncomingCall(
                    from_=lsp.CallHierarchyItem(
                        name=caller_name,
                        kind=lsp.SymbolKind.Function,
                        uri=uris.from_fs_path(full),
                        range=lsp.Range(
                            start=lsp.Position(line=max(0, lineno - 1), character=0),
                            end=lsp.Position(line=max(0, lineno - 1), character=len(caller_name)),
                        ),
                        selection_range=lsp.Range(
                            start=lsp.Position(line=max(0, lineno - 1), character=0),
                            end=lsp.Position(line=max(0, lineno - 1), character=len(caller_name)),
                        ),
                    ),
                    from_ranges=[lsp.Range(
                        start=lsp.Position(line=max(0, lineno - 1), character=0),
                        end=lsp.Position(line=max(0, lineno - 1), character=0),
                    )],
                ))

        return results if results else None

    @ls.feature(lsp.CALL_HIERARCHY_OUTGOING_CALLS)
    def on_outgoing_calls(params: lsp.CallHierarchyOutgoingCallsParams) -> list[lsp.CallHierarchyOutgoingCall] | None:
        project = _project_or_none()
        if project is None:
            return None
        name = params.item.name
        results: list[lsp.CallHierarchyOutgoingCall] = []

        for stmts in project.index.files.values():
            callees = _find_callees_from_label(stmts, name)
            for callee_name, lineno in callees:
                callee_sym = project.index.labels.get(callee_name)
                if not callee_sym:
                    continue
                full = os.path.join(project.gamedir, callee_sym.filename)
                results.append(lsp.CallHierarchyOutgoingCall(
                    to=lsp.CallHierarchyItem(
                        name=callee_name,
                        kind=lsp.SymbolKind.Function,
                        uri=uris.from_fs_path(full),
                        range=lsp.Range(
                            start=lsp.Position(line=max(0, callee_sym.linenumber - 1), character=0),
                            end=lsp.Position(line=max(0, callee_sym.linenumber - 1), character=len(callee_name)),
                        ),
                        selection_range=lsp.Range(
                            start=lsp.Position(line=max(0, callee_sym.linenumber - 1), character=0),
                            end=lsp.Position(line=max(0, callee_sym.linenumber - 1), character=len(callee_name)),
                        ),
                    ),
                    from_ranges=[lsp.Range(
                        start=lsp.Position(line=max(0, lineno - 1), character=0),
                        end=lsp.Position(line=max(0, lineno - 1), character=0),
                    )],
                ))

        return results if results else None

    @ls.feature(lsp.TEXT_DOCUMENT_LINKED_EDITING_RANGE)
    def on_linked_editing_range(params: lsp.LinkedEditingRangeParams) -> lsp.LinkedEditingRanges | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None
        sym = project.index.lookup(word)
        if not sym or sym.kind != "label":
            return None

        path = uris.to_fs_path(params.text_document.uri)
        rel = project._elide(path)
        stmts = project.index.files.get(rel)
        if not stmts:
            return None

        hits = _find_all_name_positions_in_file(stmts, project.index, rel, word)
        if not hits:
            return None

        ranges = [
            lsp.Range(
                start=lsp.Position(line=line, character=col),
                end=lsp.Position(line=line, character=col + length),
            )
            for line, col, length in _token_occurrences(doc.source, word, {hit[0] for hit in hits})
        ]

        if not ranges:
            return None

        return lsp.LinkedEditingRanges(ranges=ranges)

    @ls.feature(lsp.TEXT_DOCUMENT_SELECTION_RANGE)
    def on_selection_range(params: lsp.SelectionRangeParams) -> list[lsp.SelectionRange] | None:
        doc = ls.workspace.get_text_document(params.text_document.uri)
        lines = doc.source.split("\n")
        results: list[lsp.SelectionRange] = []

        for pos in params.positions:
            results.append(_compute_selection_range(pos, lines))

        return results

    @ls.feature(lsp.TEXT_DOCUMENT_FORMATTING)
    def on_formatting(params: lsp.DocumentFormattingParams) -> list[lsp.TextEdit] | None:
        doc = ls.workspace.get_text_document(params.text_document.uri)
        tab_size = params.options.tab_size
        insert_spaces = params.options.insert_spaces
        return _format_renpy(doc.source, tab_size, insert_spaces)

    @ls.feature(lsp.TEXT_DOCUMENT_DOCUMENT_HIGHLIGHT)
    def on_document_highlight(params: lsp.DocumentHighlightParams) -> list[lsp.DocumentHighlight] | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None

        path = uris.to_fs_path(params.text_document.uri)
        rel = project._elide(path)
        stmts = project.index.files.get(rel)
        if stmts is None:
            return None

        hits = _find_all_name_positions_in_file(stmts, project.index, rel, word)
        if not hits:
            return None

        results: list[lsp.DocumentHighlight] = []
        sym = project.index.lookup(word)
        for line, col, length in _token_occurrences(doc.source, word, {hit[0] for hit in hits}):
            kind = lsp.DocumentHighlightKind.Write if (sym and sym.linenumber == line + 1) else lsp.DocumentHighlightKind.Read
            results.append(lsp.DocumentHighlight(
                range=lsp.Range(
                    start=lsp.Position(line=line, character=col),
                    end=lsp.Position(line=line, character=col + length),
                ),
                kind=kind,
            ))

        return results if results else None

    @ls.feature(lsp.TEXT_DOCUMENT_PREPARE_RENAME)
    def on_prepare_rename(params: lsp.PrepareRenameParams) -> lsp.Range | None:
        project = _project_or_none()
        if project is None:
            return None
        doc = ls.workspace.get_text_document(params.text_document.uri)
        word = _word_at(doc, params.position)
        if not word:
            return None

        sym = project.index.lookup(word)
        if not sym:
            return None

        if sym.kind not in ("label", "screen", "transform", "define", "default", "character"):
            return None

        try:
            line = doc.lines[params.position.line]
        except IndexError:
            return None

        start = params.position.character
        end = params.position.character
        while start > 0 and (line[start - 1].isalnum() or line[start - 1] in "_."):
            start -= 1
        while end < len(line) and (line[end].isalnum() or line[end] in "_."):
            end += 1

        return lsp.Range(
            start=lsp.Position(line=params.position.line, character=start),
            end=lsp.Position(line=params.position.line, character=end),
        )

    @ls.feature(
        lsp.TEXT_DOCUMENT_ON_TYPE_FORMATTING,
        lsp.DocumentOnTypeFormattingOptions(
            first_trigger_character="\n",
            more_trigger_character=[":"],
        ),
    )
    def on_type_formatting(params: lsp.DocumentOnTypeFormattingParams) -> list[lsp.TextEdit] | None:
        doc = ls.workspace.get_text_document(params.text_document.uri)
        pos = params.position
        tab_size = params.options.tab_size
        insert_spaces = params.options.insert_spaces

        if params.ch == "\n":
            return _on_newline(doc, pos, tab_size, insert_spaces)
        if params.ch == ":":
            return None

        return None

    return ls


def _find_references_in_stmts(stmts: list[Any], name: str, include_definitions: bool = True) -> list[int]:
    hits: list[int] = []

    def walk(nodes: list[Any]) -> None:
        for node in nodes:
            cls = type(node).__name__

            if cls == "Jump":
                target = getattr(node, "target", None)
                if target == name:
                    hits.append(node.linenumber)
            elif cls == "Call":
                label = getattr(node, "label", None)
                if label == name:
                    hits.append(node.linenumber)
            elif cls == "Label":
                if include_definitions and getattr(node, "name", None) == name:
                    hits.append(node.linenumber)
            elif cls == "Screen":
                screen = getattr(node, "screen", None)
                if include_definitions and screen and getattr(screen, "name", None) == name:
                    hits.append(node.linenumber)
                if screen:
                    hits.extend(screen_use_lines(screen, name))
            elif cls == "Show" or cls == "Scene":
                imspec = getattr(node, "imspec", None)
                if imspec and isinstance(imspec, tuple) and len(imspec) > 0:
                    img_name = imspec[0]
                    if isinstance(img_name, tuple):
                        if name in img_name:
                            hits.append(node.linenumber)
                    elif img_name == name:
                        hits.append(node.linenumber)
            elif cls in ("Define", "Default"):
                if include_definitions and getattr(node, "varname", None) == name:
                    hits.append(node.linenumber)
            elif cls in ("Say", "TranslateSay"):
                who = getattr(node, "who", None)
                if who == name:
                    hits.append(node.linenumber)

            for block in child_blocks(node):
                walk(block)

    walk(stmts)
    return hits


def _find_all_name_positions(stmts: list[Any], name: str) -> list[tuple[int, int, int]]:
    """Find (line, col, length) positions where `name` appears as a reference or definition."""
    hit_lines: list[int] = []

    def walk(nodes: list[Any]) -> None:
        for node in nodes:
            cls = type(node).__name__

            if cls == "Jump":
                if getattr(node, "target", None) == name:
                    hit_lines.append(node.linenumber)
            elif cls == "Call":
                if getattr(node, "label", None) == name:
                    hit_lines.append(node.linenumber)
            elif cls == "Label":
                if getattr(node, "name", None) == name:
                    hit_lines.append(node.linenumber)
            elif cls in ("Define", "Default"):
                if getattr(node, "varname", None) == name:
                    hit_lines.append(node.linenumber)
            elif cls in ("Say", "TranslateSay"):
                if getattr(node, "who", None) == name:
                    hit_lines.append(node.linenumber)
            elif cls == "Transform":
                if getattr(node, "varname", None) == name:
                    hit_lines.append(node.linenumber)
            elif cls == "Screen":
                screen = getattr(node, "screen", None)
                if screen and getattr(screen, "name", None) == name:
                    hit_lines.append(node.linenumber)
                if screen:
                    hit_lines.extend(screen_use_lines(screen, name))
            elif cls in ("Show", "Scene"):
                imspec = getattr(node, "imspec", None)
                if imspec and isinstance(imspec, tuple) and len(imspec) > 0:
                    img_name = imspec[0]
                    if isinstance(img_name, tuple):
                        if name in img_name:
                            hit_lines.append(node.linenumber)
                    elif img_name == name:
                        hit_lines.append(node.linenumber)

            for block in child_blocks(node):
                walk(block)

    walk(stmts)

    if not hit_lines:
        return []

    return [(line, 0, len(name)) for line in hit_lines]


def _indexed_screen_hit_lines(index: ProjectIndex, filename: str, name: str) -> list[int]:
    lines: list[int] = []
    definition = index.screens.get(name)
    if definition and definition.filename == filename:
        lines.append(definition.linenumber)
    lines.extend(index.screen_uses.get(filename, {}).get(name, ()))
    return lines


def _find_references_in_file(
        stmts: list[Any],
        index: ProjectIndex,
        filename: str,
        name: str,
        include_definitions: bool = True,
) -> list[int]:
    hits = _find_references_in_stmts(stmts, name, include_definitions)
    return list(dict.fromkeys(hits + _indexed_screen_hit_lines(index, filename, name)))


def _find_all_name_positions_in_file(
        stmts: list[Any],
        index: ProjectIndex,
        filename: str,
        name: str,
) -> list[tuple[int, int, int]]:
    lines = [line for line, _col, _length in _find_all_name_positions(stmts, name)]
    lines.extend(_indexed_screen_hit_lines(index, filename, name))
    return [(line, 0, len(name)) for line in dict.fromkeys(lines)]


def _find_word_in_line(line: str, word: str) -> int:
    import re
    m = re.search(r'\b' + re.escape(word) + r'\b', line)
    return m.start() if m else -1


def _find_name_col(line: str, name: str) -> int:
    """Column of `name` in `line`, tolerating names that word boundaries
    don't bracket, such as the leading dot of a local label."""
    col = _find_word_in_line(line, name)
    if col >= 0:
        return col
    return line.find(name)


def _source_for_file(ls: RenpyLanguageServer, uri: str, path: str) -> str | None:
    if uri in ls.workspace.text_documents:
        return ls.workspace.get_text_document(uri).source
    try:
        with open(path, "r", encoding="utf-8") as source_file:
            return source_file.read()
    except OSError:
        return None


def _token_occurrences(
        source: str,
        name: str,
        one_based_lines: set[int],
        tokens: list[SemanticToken] | None = None,
) -> list[tuple[int, int, int]]:
    lines = source.split("\n")
    result: list[tuple[int, int, int]] = []

    for token in (tokenize(source) if tokens is None else tokens):
        if token.line + 1 not in one_based_lines:
            continue
        if token.token_type in (TokenType.COMMENT, TokenType.STRING):
            continue
        try:
            text = lines[token.line][token.col:token.col + token.length]
        except IndexError:
            continue
        if text == name:
            result.append((token.line, token.col, token.length))

    return result


def _reference_ranges(
        source: str | None,
        name: str,
        hit_lines: list[int],
        tokens: list[SemanticToken] | None = None,
) -> list[tuple[int, int, int]]:
    """(zero-based line, column, length) for every occurrence of `name` on the
    given one-based hit lines. The tokenizer supplies the columns; a line it
    yields nothing for falls back to a plain scan so the hit is never dropped."""
    if source is None:
        return [(max(0, line - 1), 0, len(name)) for line in hit_lines]

    lines = source.split("\n")
    by_line: dict[int, list[tuple[int, int, int]]] = {}
    for occurrence in _token_occurrences(source, name, set(hit_lines), tokens):
        by_line.setdefault(occurrence[0], []).append(occurrence)

    result: list[tuple[int, int, int]] = []
    for line in hit_lines:
        zero_based = max(0, line - 1)
        found = by_line.get(zero_based)
        if found:
            result.extend(found)
            continue
        text = lines[zero_based] if zero_based < len(lines) else ""
        col = _find_name_col(text, name)
        result.append((zero_based, max(0, col), len(name) if col >= 0 else 0))

    return result


def _full_path(project: Project, rel: str) -> str:
    """Absolute path for an index-relative filename, which may name a file
    under the engine's common/ directory rather than the game's."""
    full = os.path.join(project.gamedir, rel)
    if not os.path.exists(full) and rel.startswith("common/"):
        full = os.path.join(project.renpy_base, "renpy", "common", rel[len("common/"):])
    return full


class _ReferenceScanner:
    """Locates every use of a name across the project index.

    Sources and their token streams are read once per scanner, so a code lens
    pass that asks about every declaration in a file pays for each source file
    a single time."""

    def __init__(self, ls: RenpyLanguageServer, project: Project) -> None:
        self._ls = ls
        self._project = project
        self._sources: dict[str, tuple[str, str | None, list[SemanticToken] | None]] = {}

    def _file(self, rel: str) -> tuple[str, str | None, list[SemanticToken] | None]:
        cached = self._sources.get(rel)
        if cached is None:
            path = _full_path(self._project, rel)
            uri = uris.from_fs_path(path)
            source = _source_for_file(self._ls, uri, path)
            cached = (uri, source, tokenize(source) if source is not None else None)
            self._sources[rel] = cached
        return cached

    def locations(self, name: str, include_definitions: bool) -> list[lsp.Location]:
        results: list[lsp.Location] = []
        index = self._project.index

        for rel, stmts in index.files.items():
            hits = _find_references_in_file(stmts, index, rel, name, include_definitions)
            if not hits:
                continue
            uri, source, tokens = self._file(rel)
            for line, col, length in _reference_ranges(source, name, hits, tokens):
                results.append(lsp.Location(
                    uri=uri,
                    range=lsp.Range(
                        start=lsp.Position(line=line, character=col),
                        end=lsp.Position(line=line, character=col + length),
                    ),
                ))

        return results


def _on_newline(doc: workspace.TextDocument, pos: lsp.Position, tab_size: int, insert_spaces: bool) -> list[lsp.TextEdit] | None:
    """Auto-indent after newline based on the previous line's context."""
    if pos.line == 0:
        return None

    try:
        prev_line = doc.lines[pos.line - 1]
    except IndexError:
        return None

    prev_stripped = prev_line.rstrip()
    prev_indent = len(prev_line) - len(prev_line.lstrip(" "))
    indent_unit = " " * tab_size if insert_spaces else "\t"

    if prev_stripped.endswith(":"):
        new_indent = prev_indent + tab_size
    else:
        new_indent = prev_indent

    current_line = doc.lines[pos.line] if pos.line < len(doc.lines) else ""
    current_indent = len(current_line) - len(current_line.lstrip(" "))

    if current_indent == new_indent:
        return None

    new_prefix = indent_unit * (new_indent // tab_size) if insert_spaces else indent_unit * new_indent
    return [lsp.TextEdit(
        range=lsp.Range(
            start=lsp.Position(line=pos.line, character=0),
            end=lsp.Position(line=pos.line, character=current_indent),
        ),
        new_text=new_prefix,
    )]


def _find_callers_of_label(stmts: list[Any], target: str) -> list[tuple[str, int]]:
    """Find (enclosing_label_name, line) pairs where target is jumped/called from."""
    results: list[tuple[str, int]] = []
    current_label = "<top-level>"

    def walk(nodes: list[Any]) -> None:
        nonlocal current_label
        for node in nodes:
            cls = type(node).__name__

            if cls == "Label":
                old_label = current_label
                current_label = getattr(node, "name", None) or current_label
                block = getattr(node, "block", None)
                if block:
                    walk(block)
                current_label = old_label
            elif cls == "Jump":
                if getattr(node, "target", None) == target and not getattr(node, "expression", None):
                    results.append((current_label, node.linenumber))
            elif cls == "Call":
                if getattr(node, "label", None) == target and not getattr(node, "expression", None):
                    results.append((current_label, node.linenumber))
            else:
                for block in child_blocks(node):
                    walk(block)

    walk(stmts)
    return results


def _find_callees_from_label(stmts: list[Any], label_name: str) -> list[tuple[str, int]]:
    """Find (target_label, line) pairs jumped/called from within label_name."""
    results: list[tuple[str, int]] = []

    def walk_block(nodes: list[Any]) -> None:
        for node in nodes:
            cls = type(node).__name__
            if cls == "Jump":
                target = getattr(node, "target", None)
                if target and not getattr(node, "expression", None):
                    results.append((target, node.linenumber))
            elif cls == "Call":
                target = getattr(node, "label", None)
                if target and not getattr(node, "expression", None):
                    results.append((target, node.linenumber))
            else:
                for block in child_blocks(node):
                    walk_block(block)

    def find_label(nodes: list[Any]) -> None:
        for node in nodes:
            cls = type(node).__name__
            if cls == "Label":
                if getattr(node, "name", None) == label_name:
                    block = getattr(node, "block", None)
                    if block:
                        walk_block(block)
                    return
                block = getattr(node, "block", None)
                if block:
                    find_label(block)
            else:
                for block in child_blocks(node):
                    find_label(block)

    find_label(stmts)
    return results


def _compute_selection_range(pos: lsp.Position, lines: list[str]) -> lsp.SelectionRange:
    line_idx = pos.line
    col = pos.character

    if line_idx >= len(lines):
        r = lsp.Range(start=pos, end=pos)
        return lsp.SelectionRange(range=r)

    line = lines[line_idx]
    line_len = len(line)

    word_start = col
    word_end = col
    while word_start > 0 and (line[word_start - 1].isalnum() or line[word_start - 1] in "_."):
        word_start -= 1
    while word_end < line_len and (line[word_end].isalnum() or line[word_end] in "_."):
        word_end += 1

    word_range = lsp.Range(
        start=lsp.Position(line=line_idx, character=word_start),
        end=lsp.Position(line=line_idx, character=word_end),
    )

    line_range = lsp.Range(
        start=lsp.Position(line=line_idx, character=0),
        end=lsp.Position(line=line_idx, character=line_len),
    )

    indent = len(line) - len(line.lstrip(" "))
    block_start = line_idx
    block_end = line_idx
    for i in range(line_idx + 1, len(lines)):
        next_line = lines[i]
        if not next_line.strip():
            block_end = i
            continue
        l_indent = len(next_line) - len(next_line.lstrip(" "))
        if l_indent > indent:
            block_end = i
        else:
            break

    block_range = lsp.Range(
        start=lsp.Position(line=block_start, character=0),
        end=lsp.Position(line=block_end, character=len(lines[block_end]) if block_end < len(lines) else 0),
    )

    file_range = lsp.Range(
        start=lsp.Position(line=0, character=0),
        end=lsp.Position(line=len(lines) - 1, character=len(lines[-1]) if lines else 0),
    )

    return lsp.SelectionRange(
        range=word_range,
        parent=lsp.SelectionRange(
            range=line_range,
            parent=lsp.SelectionRange(
                range=block_range,
                parent=lsp.SelectionRange(range=file_range),
            ),
        ),
    )


def _format_renpy(source: str, tab_size: int, insert_spaces: bool) -> list[lsp.TextEdit] | None:
    lines = source.split("\n")
    indent_unit = " " * tab_size if insert_spaces else "\t"
    result_lines: list[str] = []
    changed = False

    indent_stack: list[int] = [0]

    for line in lines:
        stripped = line.strip()

        if not stripped:
            result_lines.append("")
            continue

        current_indent = len(line) - len(line.lstrip(" "))
        if line.lstrip().startswith("\t"):
            current_indent = len(line) - len(line.lstrip("\t "))

        while len(indent_stack) > 1 and current_indent < indent_stack[-1]:
            indent_stack.pop()

        if len(indent_stack) > 1 and current_indent > indent_stack[-1]:
            pass
        elif current_indent > indent_stack[-1]:
            indent_stack.append(current_indent)

        level = len(indent_stack) - 1
        expected_prefix = indent_unit * level

        if stripped.startswith("#"):
            new_line = expected_prefix + stripped
        else:
            new_line = expected_prefix + stripped

        if new_line != line:
            changed = True
        result_lines.append(new_line)

        if stripped.endswith(":") and not stripped.startswith("#"):
            indent_stack.append(current_indent + tab_size)

    if not changed:
        return None

    new_source = "\n".join(result_lines)
    if new_source == source:
        return None

    return [lsp.TextEdit(
        range=lsp.Range(
            start=lsp.Position(line=0, character=0),
            end=lsp.Position(line=len(lines) - 1, character=len(lines[-1]) if lines else 0),
        ),
        new_text=new_source,
    )]


_FILE_PATH_RE = re.compile(r'["\']([a-zA-Z0-9_/\-]+\.(?:png|jpg|jpeg|webp|gif|ogg|mp3|wav|opus|flac|ttf|otf|woff|woff2))["\']')


def _find_document_links(source: str, project: Project) -> list[lsp.DocumentLink]:
    links: list[lsp.DocumentLink] = []
    lines = source.split("\n")

    for lineno, line in enumerate(lines):
        for m in _FILE_PATH_RE.finditer(line):
            file_path = m.group(1)
            start_col = m.start(1)
            end_col = m.end(1)

            full = os.path.join(project.gamedir, file_path)
            if os.path.exists(full):
                links.append(lsp.DocumentLink(
                    range=lsp.Range(
                        start=lsp.Position(line=lineno, character=start_col),
                        end=lsp.Position(line=lineno, character=end_col),
                    ),
                    target=uris.from_fs_path(full),
                    tooltip=file_path,
                ))

    return links


def _compute_code_lenses(
        stmts: list[Any],
        index: ProjectIndex,
        scanner: _ReferenceScanner,
        uri: str,
        filename: str = "",
        source: str | None = None,
) -> list[lsp.CodeLens]:
    lenses: list[lsp.CodeLens] = []
    seen_screens: set[str] = set()
    source_lines = source.split("\n") if source is not None else []

    def name_position(linenumber: int, name: str) -> lsp.Position:
        """Where the reference lookup starts: the declared name itself, since
        column 0 of a declaration line holds the statement keyword."""
        line = max(0, linenumber - 1)
        col = _find_name_col(source_lines[line], name) if line < len(source_lines) else -1
        return lsp.Position(line=line, character=max(0, col))

    def reference_lens(linenumber: int, name: str) -> lsp.CodeLens:
        """The peek is handed the very list the title counts, so the two can
        never disagree. Declarations are left out of both: a symbol is not a
        reference to itself."""
        locations = scanner.locations(name, include_definitions=False)
        line = max(0, linenumber - 1)
        return lsp.CodeLens(
            range=lsp.Range(
                start=lsp.Position(line=line, character=0),
                end=lsp.Position(line=line, character=0),
            ),
            command=lsp.Command(
                title=f"{len(locations)} reference{'s' if len(locations) != 1 else ''}",
                command="renpy.showReferences",
                arguments=[uri, name_position(linenumber, name), locations],
            ),
        )

    def walk(nodes: list[Any]) -> None:
        for node in nodes:
            cls = type(node).__name__

            if cls == "Label":
                name = getattr(node, "name", None)
                if name and isinstance(name, str) and not name.startswith("_call_"):
                    lens = reference_lens(node.linenumber, name)
                    lenses.append(lens)
                    lenses.append(lsp.CodeLens(
                        range=lens.range,
                        command=lsp.Command(
                            title="$(play) Run from here",
                            command="renpy.debug.runFromLabel",
                            arguments=[name],
                        ),
                    ))
            elif cls == "Screen":
                screen = getattr(node, "screen", None)
                name = getattr(screen, "name", None) if screen else None
                if name:
                    seen_screens.add(name)
                    lenses.append(reference_lens(node.linenumber, name))
            elif cls == "Transform":
                name = getattr(node, "varname", None)
                if name:
                    lenses.append(reference_lens(node.linenumber, name))

            for block in child_blocks(node):
                walk(block)

    walk(stmts)

    for name, sym in index.screens.items():
        if sym.filename != filename or name in seen_screens:
            continue
        lenses.append(reference_lens(sym.linenumber, name))

    return lenses


def _compute_token_delta(old_data: list[int], new_data: list[int]) -> list[lsp.SemanticTokensEdit] | None:
    """Compute minimal delta between old and new token data. Returns None if full is better."""
    if old_data == new_data:
        return []

    old_len = len(old_data)
    new_len = len(new_data)

    start = 0
    while start < old_len and start < new_len and old_data[start] == new_data[start]:
        start += 1

    if start == old_len and start == new_len:
        return []

    end_old = old_len - 1
    end_new = new_len - 1
    while end_old >= start and end_new >= start and old_data[end_old] == new_data[end_new]:
        end_old -= 1
        end_new -= 1

    delete_count = end_old - start + 1
    insert_data = new_data[start:end_new + 1]

    if delete_count + len(insert_data) > max(old_len, new_len) // 2:
        return None

    return [lsp.SemanticTokensEdit(start=start, delete_count=delete_count, data=insert_data)]


def _extract_jumps(stmts: list[Any], filename: str) -> list[dict]:
    """Extract jump/call edges from AST for dialogue graph."""
    edges: list[dict] = []
    current_label = None

    def walk(nodes: list[Any]) -> None:
        nonlocal current_label
        for node in nodes:
            cls = type(node).__name__
            if cls == "Label":
                current_label = getattr(node, "name", None)
                block = getattr(node, "block", None)
                if block:
                    walk(block)
            elif cls == "Jump":
                target = getattr(node, "target", None)
                if target and current_label and not getattr(node, "expression", None):
                    edges.append({"from": current_label, "to": target, "type": "jump", "file": filename, "line": node.linenumber})
            elif cls == "Call":
                target = getattr(node, "label", None)
                if target and current_label and not getattr(node, "expression", None):
                    edges.append({"from": current_label, "to": target, "type": "call", "file": filename, "line": node.linenumber})
            elif cls == "Menu":
                items = getattr(node, "items", None)
                if items:
                    for menu_label, _condition, block in items:
                        if block:
                            if menu_label and current_label:
                                edges.append({"from": current_label, "to": f"menu_choice:{menu_label[:30]}", "type": "choice", "label": menu_label[:30], "file": filename, "line": node.linenumber})
                            walk(block)
            elif cls != "Label":
                for block in child_blocks(node):
                    walk(block)

    walk(stmts)
    return edges


_SCREEN_DISPLAYABLE_KEYWORDS = frozenset({
    "vbox", "hbox", "fixed", "grid", "frame", "window", "text", "textbutton",
    "button", "imagebutton", "input", "bar", "vbar", "viewport", "imagemap",
    "hotspot", "hotbar", "add", "null", "timer", "key", "use", "for", "if",
    "elif", "else", "default", "python", "has", "drag", "draggroup",
    "mousearea", "side", "label",
})

_ATL_KEYWORDS = frozenset({
    "linear", "ease", "easein", "easeout", "easeinout", "pause", "block",
    "parallel", "choice", "repeat", "time", "on", "event", "function",
    "contains", "show", "hide", "warp", "circles", "clockwise",
    "counterclockwise", "knot", "subpixel", "pass",
})


def _compute_extract_actions(doc: workspace.TextDocument, uri: str, sel: lsp.Range) -> list[lsp.CodeAction]:
    """Compute Extract Screen / Extract Transform code actions for a selection."""
    actions: list[lsp.CodeAction] = []
    start_line = sel.start.line
    end_line = sel.end.line

    if start_line >= end_line:
        return actions

    lines = doc.source.split("\n")
    selected_lines = lines[start_line:end_line + 1]

    if not selected_lines:
        return actions

    first_stripped = selected_lines[0].strip()
    if not first_stripped:
        return actions

    first_word = first_stripped.split()[0] if first_stripped.split() else ""
    indent = len(selected_lines[0]) - len(selected_lines[0].lstrip(" "))

    if first_word in _SCREEN_DISPLAYABLE_KEYWORDS:
        screen_body = "\n".join("    " + line.strip() for line in selected_lines if line.strip())
        new_screen = f"\n\nscreen extracted_screen():\n{screen_body}\n"
        use_line = " " * indent + "use extracted_screen\n"

        line_count = len(lines)
        edit = lsp.WorkspaceEdit(
            changes={
                uri: [
                    lsp.TextEdit(
                        range=lsp.Range(
                            start=lsp.Position(line=start_line, character=0),
                            end=lsp.Position(line=end_line, character=len(lines[end_line])),
                        ),
                        new_text=use_line.rstrip("\n"),
                    ),
                    lsp.TextEdit(
                        range=lsp.Range(
                            start=lsp.Position(line=line_count - 1, character=len(lines[-1])),
                            end=lsp.Position(line=line_count - 1, character=len(lines[-1])),
                        ),
                        new_text=new_screen,
                    ),
                ]
            }
        )
        actions.append(lsp.CodeAction(
            title="Extract to new screen",
            kind=lsp.CodeActionKind.RefactorExtract,
            edit=edit,
        ))

    elif first_word in _ATL_KEYWORDS or first_word in _ATL_PROPERTIES:
        transform_body = "\n".join("    " + line.strip() for line in selected_lines if line.strip())
        new_transform = f"\n\ntransform extracted_transform:\n{transform_body}\n"
        ref_line = " " * indent + "extracted_transform\n"

        line_count = len(lines)
        edit = lsp.WorkspaceEdit(
            changes={
                uri: [
                    lsp.TextEdit(
                        range=lsp.Range(
                            start=lsp.Position(line=start_line, character=0),
                            end=lsp.Position(line=end_line, character=len(lines[end_line])),
                        ),
                        new_text=ref_line.rstrip("\n"),
                    ),
                    lsp.TextEdit(
                        range=lsp.Range(
                            start=lsp.Position(line=line_count - 1, character=len(lines[-1])),
                            end=lsp.Position(line=line_count - 1, character=len(lines[-1])),
                        ),
                        new_text=new_transform,
                    ),
                ]
            }
        )
        actions.append(lsp.CodeAction(
            title="Extract to new transform",
            kind=lsp.CodeActionKind.RefactorExtract,
            edit=edit,
        ))

    return actions


def _publish_workspace_diagnostics(ls: RenpyLanguageServer, project: Project) -> None:
    index = project.index

    for rel in sorted(set(index.parse_errors) | set(index.lint_warnings) | set(index.files)):
        diags = _parse_errors_to_diagnostics(index.parse_errors.get(rel, []))
        diags.extend(_lint_warnings_to_diagnostics(index.lint_warnings.get(rel, [])))

        stmts = index.files.get(rel)
        # Engine internals are not the game author's to fix, and their
        # label calls are frequently guarded by has_label checks.
        if stmts and not rel.startswith("common/"):
            diags.extend(_find_undefined_refs(stmts, index))

        if not diags:
            continue

        full = _full_path(project, rel)
        if os.path.exists(full):
            ls.text_document_publish_diagnostics(lsp.PublishDiagnosticsParams(uri=uris.from_fs_path(full), diagnostics=diags))


def _compute_inlay_hints(source: str, project: Project, visible_range: lsp.Range) -> list[lsp.InlayHint]:
    hints: list[lsp.InlayHint] = []
    lines = source.split("\n")
    start_line = visible_range.start.line
    end_line = min(visible_range.end.line, len(lines) - 1)

    for lineno in range(start_line, end_line + 1):
        line = lines[lineno]
        stripped = line.lstrip(" ")
        if not stripped or stripped.startswith("#"):
            continue

        parts = stripped.split(None, 1)
        if len(parts) < 2:
            continue

        word = parts[0]
        rest = parts[1]

        if not rest or rest[0] not in "\"'`":
            continue

        if word in project.index.characters:
            sym = project.index.characters[word]
            char_name = _extract_character_name(sym.detail)
            if char_name:
                col = len(line) - len(stripped) + len(word)
                hints.append(lsp.InlayHint(
                    position=lsp.Position(line=lineno, character=col),
                    label=f" {char_name}",
                    kind=lsp.InlayHintKind.Type,
                    padding_left=False,
                    padding_right=True,
                ))

    return hints


def _extract_character_name(detail: str) -> str | None:
    if not detail:
        return None
    for pattern in ['_("', "_('", '("', "('"]:
        start = detail.find(pattern)
        if start != -1:
            start += len(pattern)
            quote = pattern[-1]
            end = detail.find(quote, start)
            if end != -1:
                return detail[start:end]
    return None


def _extract_type_from_detail(detail: str) -> str | None:
    """Extract the type name from a define/default detail string like 'Character("Eileen")'."""
    if not detail:
        return None
    paren = detail.find("(")
    if paren == -1:
        return None
    type_name = detail[:paren].strip()
    if type_name and type_name[0].isupper():
        return type_name
    return None


def _find_undefined_refs(stmts: list[Any], index: ProjectIndex) -> list[lsp.Diagnostic]:
    diags: list[lsp.Diagnostic] = []

    def walk(nodes: list[Any]) -> None:
        for node in nodes:
            cls = type(node).__name__

            if cls == "Jump":
                target = getattr(node, "target", None)
                expression = getattr(node, "expression", None)
                if target and not expression and target not in index.labels:
                    diags.append(lsp.Diagnostic(
                        range=lsp.Range(
                            start=lsp.Position(line=max(0, node.linenumber - 1), character=0),
                            end=lsp.Position(line=max(0, node.linenumber - 1), character=1000),
                        ),
                        message=f"Undefined label '{target}'",
                        severity=lsp.DiagnosticSeverity.Warning,
                        source="renpy",
                    ))
            elif cls == "Call":
                label = getattr(node, "label", None)
                expression = getattr(node, "expression", None)
                if label and not expression and label not in index.labels:
                    diags.append(lsp.Diagnostic(
                        range=lsp.Range(
                            start=lsp.Position(line=max(0, node.linenumber - 1), character=0),
                            end=lsp.Position(line=max(0, node.linenumber - 1), character=1000),
                        ),
                        message=f"Undefined label '{label}'",
                        severity=lsp.DiagnosticSeverity.Warning,
                        source="renpy",
                    ))

            for block in child_blocks(node):
                walk(block)

    walk(stmts)
    return diags


def _is_game_file(project: Project, path: str) -> bool:
    """Undefined-reference warnings only make sense for the project's own
    scripts. Engine files — the SDK's common/ or a game's shipped
    runtime — guard label calls with has_label checks and are not the
    game author's to fix."""
    gamedir = os.path.abspath(project.gamedir) + os.sep
    return os.path.abspath(path).startswith(gamedir)


def _refresh_diagnostics(ls: RenpyLanguageServer, uri: str) -> None:
    if not _scan_done.is_set():
        return
    project = _project_or_none()
    if project is None:
        return
    path = uris.to_fs_path(uri)
    doc = ls.workspace.get_text_document(uri)
    project.reparse_file(path, doc.source)

    rel = project._elide(path)
    diags = _parse_errors_to_diagnostics(project.index.parse_errors.get(rel, []))
    diags.extend(_lint_warnings_to_diagnostics(project.index.lint_warnings.get(rel, [])))

    stmts = project.index.files.get(rel)
    if stmts and _is_game_file(project, path):
        diags.extend(_find_undefined_refs(stmts, project.index))

    ls.text_document_publish_diagnostics(lsp.PublishDiagnosticsParams(uri=uri, diagnostics=diags))


def _refresh_diagnostics_nondestructive(ls: RenpyLanguageServer, uri: str) -> None:
    """Parse the buffer for diagnostics without updating the project index.

    During editing, syntax is naturally broken. We parse the buffer to show
    errors but do NOT remove/replace symbols in the project index, so
    completions remain stable between saves.
    """
    if not _scan_done.is_set():
        return
    project = _project_or_none()
    if project is None:
        return
    doc = ls.workspace.get_text_document(uri)
    path = uris.to_fs_path(uri)

    import renpy.parser

    exception: Exception | None = None
    try:
        renpy.parser.parse_errors.clear()
        stmts = renpy.parser.parse(path, doc.source)
    except Exception as e:  # noqa: BLE001 - incomplete editor buffers may fail anywhere in the parser
        exception = e
        stmts = None

    diags: list[lsp.Diagnostic] = []
    raw_errors = list(renpy.parser.parse_errors)
    if exception is not None:
        raw_errors.append(str(exception))
    errors, _limitations = _partition_parse_errors(raw_errors, doc.source)
    if errors:
        diags = _parse_errors_to_diagnostics(errors)
    elif stmts and _is_game_file(project, path):
        diags = _find_undefined_refs(stmts, project.index)

    # Statement lint runs against the index, which is deliberately left at
    # the last complete parse. Carrying its warnings through means they
    # stay put while typing instead of clearing on every keystroke.
    diags.extend(_lint_warnings_to_diagnostics(project.index.lint_warnings.get(project._elide(path), [])))

    ls.text_document_publish_diagnostics(lsp.PublishDiagnosticsParams(uri=uri, diagnostics=diags))


def _compute_folding_ranges(source: str) -> list[lsp.FoldingRange]:
    lines = source.split("\n")
    ranges: list[lsp.FoldingRange] = []
    indent_stack: list[tuple[int, int]] = []

    for i, line in enumerate(lines):
        if not line.strip():
            continue

        indent = len(line) - len(line.lstrip(" "))

        while indent_stack and indent_stack[-1][0] >= indent:
            _start_indent, start_line = indent_stack.pop()
            if i - 1 > start_line:
                ranges.append(lsp.FoldingRange(
                    start_line=start_line,
                    end_line=i - 1,
                    kind=lsp.FoldingRangeKind.Region,
                ))

        stripped = line.strip()
        if stripped.endswith(":"):
            indent_stack.append((indent, i))

    last_line = len(lines) - 1
    while indent_stack:
        _start_indent, start_line = indent_stack.pop()
        if last_line > start_line:
            ranges.append(lsp.FoldingRange(
                start_line=start_line,
                end_line=last_line,
                kind=lsp.FoldingRangeKind.Region,
            ))

    in_comment = False
    comment_start = 0
    for i, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("#"):
            if not in_comment:
                in_comment = True
                comment_start = i
        else:
            if in_comment:
                if i - 1 > comment_start:
                    ranges.append(lsp.FoldingRange(
                        start_line=comment_start,
                        end_line=i - 1,
                        kind=lsp.FoldingRangeKind.Comment,
                    ))
                in_comment = False

    if in_comment and last_line > comment_start:
        ranges.append(lsp.FoldingRange(
            start_line=comment_start,
            end_line=last_line,
            kind=lsp.FoldingRangeKind.Comment,
        ))

    return ranges


def run_server() -> None:
    ls = create_server()
    ls.start_io()
