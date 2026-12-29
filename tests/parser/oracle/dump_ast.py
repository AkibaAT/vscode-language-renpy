"""Print one JSON object per script: dump_ast.py <sdk> <game> [<game> ...]"""

from __future__ import annotations

import json
import os
import re
import sys

from engine import boot, parse, run_early, script_files

SPACE = re.compile(r"\\\n|\s+")
munged = ""


def text(value) -> str | None:
    if value is None:
        return None
    return SPACE.sub("", str(value)).replace(munged, "__")


def texts(values) -> list:
    return [text(value) for value in values or ()]


def arguments(info) -> list | None:
    if info is None:
        return None
    rows = []
    for index, (name, value) in enumerate(info.arguments):
        star = "**" if index in info.doublestarred_indexes else "*" if index in info.starred_indexes else ""
        rows.append([star + (text(name) or ""), text(value)])
    return rows


def parameters(signature) -> list | None:
    return None if signature is None else [text(name) for name in signature.parameters]


def image(spec) -> list | None:
    if spec is None:
        return None
    name, expression, tag, at_list, layer, zorder, behind = spec
    return [
        None if expression is not None else texts(name),
        text(expression),
        text(tag),
        texts(at_list),
        text(layer),
        text(zorder),
        texts(behind),
    ]


def statements(nodes, rows: list) -> list:
    previous = None
    for node in nodes or ():
        row = statement(node)
        if row is None:
            continue
        # Monologues become one say statement per paragraph.
        if row[0] == "say" and previous and previous[0] == "say" and previous[1] == row[1]:
            previous[3] = None
            continue
        if row[0] == "init" and len(row[2]) == 1 and row[2][0][1] == row[1]:
            row = row[2][0]
        rows.append(row)
        previous = row
    return rows


def statement(node) -> list | None:
    kind = type(node).__name__
    line = node.linenumber

    def block(nodes) -> list:
        return statements(nodes, [])

    if kind in ("Pass", "EndTranslate", "PostUserStatement") or (kind == "Return" and node.expression is None):
        return [kind.lower(), line] if kind in ("Pass", "Return") else None
    if kind == "Return":
        return ["return", line, text(node.expression)]
    if kind == "Label":
        return ["label", line, text(node.name), parameters(node.parameters), bool(node.hide), block(node.block)]
    if kind == "Jump":
        return ["jump", line, text(node.target), bool(node.expression)]
    if kind == "Call":
        return ["call", line, text(node.label), bool(node.expression), arguments(node.arguments)]
    if kind == "With":
        return ["with", line, text(node.expr) or "None"] if node.paired is None else None
    if kind in ("Show", "Scene", "Hide"):
        atl = getattr(node, "atl", None)
        return [kind.lower(), line, image(node.imspec), text(getattr(node, "layer", None)), animation(atl)]
    if kind in ("ShowLayer", "Camera"):
        return [kind.lower(), line, text(node.layer), texts(node.at_list), animation(node.atl)]
    if kind == "Image":
        return ["image", line, texts(node.imgname), text(node.code.source) if node.code else None, animation(node.atl)]
    if kind == "Define":
        index = text(node.index.source) if node.index else None
        return ["define", line, text(node.store), text(node.varname), index, node.operator, text(node.code.source)]
    if kind == "Default":
        return ["default", line, text(node.store), text(node.varname), text(node.code.source)]
    if kind == "Transform":
        return ["transform", line, text(node.store), text(node.varname), parameters(node.parameters), animation(node.atl)]
    if kind in ("Python", "EarlyPython"):
        return ["python", line, kind == "EarlyPython", bool(node.hide), text(node.store), text(node.code.source)]
    if kind == "If":
        return ["if", line, [[text(condition), block(body)] for condition, body in node.entries]]
    if kind == "While":
        return ["while", line, text(node.condition), block(node.block)]
    if kind == "Menu":
        rows = []
        for index, (label, condition, body) in enumerate(node.items):
            rows.append([label, text(condition), arguments(node.item_arguments[index]), None if body is None else block(body)])
        return ["menu", line, arguments(node.arguments), text(node.set), text(node.with_), rows]
    if kind == "Say":
        return [
            "say",
            line,
            text(node.who),
            node.what,
            texts(node.attributes),
            texts(node.temporary_attributes),
            arguments(node.arguments),
            text(node.with_),
            text(node.identifier) if getattr(node, "explicit_identifier", None) else None,
        ]
    if kind == "Init":
        return ["init", line, block(node.block)]
    if kind == "Style":
        return [
            "style",
            line,
            text(node.style_name),
            text(node.parent),
            bool(node.clear),
            text(node.take),
            text(node.variant),
            texts(node.delattr),
            [[name, text(value)] for name, value in node.properties.items()],
        ]
    if kind == "Translate":
        return ["translate", line, text(node.language), text(node.identifier), block(node.block)]
    if kind in ("TranslateBlock", "TranslateEarlyBlock"):
        return ["translate", line, text(node.language), None, block(node.block)]
    if kind == "TranslateString":
        return ["translatestring", line, text(node.language), node.newloc[1]]
    if kind == "Screen":
        screen = node.screen
        return [
            "screen",
            line,
            text(screen.name),
            parameters(screen.parameters),
            text(screen.tag),
            keywords(screen),
            children(screen),
        ]
    if kind == "UserStatement":
        name = " ".join(node.parsed[0])
        return ["user", line, name, block(node.code_block), animation(node.atl)]
    if kind == "Testcase":
        return ["test", line]
    return [f"unknown {kind}", line]


def animation(block) -> list | None:
    if block is None:
        return None
    return [bool(block.animation), [motion(node) for node in block.statements]]


def motion(node) -> list:
    kind = type(node).__name__
    if kind == "RawBlock":
        return ["block", animation(node)]
    if kind == "RawRepeat":
        return ["repeat", text(node.repeats)]
    if kind == "RawContainsExpr":
        return ["contains", text(node.expression)]
    if kind == "RawChild":
        return ["child", [animation(child) for child in node.children]]
    if kind == "RawParallel":
        return ["parallel", [animation(child) for child in node.blocks]]
    if kind == "RawChoice":
        return ["choice", [[text(chance), animation(child)] for chance, child in node.choices]]
    if kind == "RawOn":
        return ["on", [[name, animation(child)] for name, child in node.handlers.items()]]
    if kind == "RawTime":
        return ["time", text(node.time)]
    if kind == "RawFunction":
        return ["function", text(node.expr)]
    if kind == "RawEvent":
        return ["event", text(node.name)]
    if kind == "RawInherit":
        return ["inherit", [name for name in (node.properties or [])]]
    return [
        "motion",
        text(node.warper),
        text(node.duration),
        text(node.warp_function),
        [[name, text(value)] for name, value in node.properties],
        [[name, texts(values)] for name, values in node.splines],
        [[text(value), text(transition)] for value, transition in node.expressions],
        text(node.revolution),
        text(node.circles),
    ]


def keywords(node) -> list:
    return [[text(name), text(value)] for name, value in node.keyword]


def children(node) -> list:
    return [child(entry) for entry in node.children]


def block_of(node) -> list:
    return [keywords(node), children(node), animation(node.atl_transform)]


def child(node) -> list:
    kind = type(node).__name__
    line = node.location[1]
    if kind == "SLDisplayable":
        return ["displayable", line, node.name, texts(node.positional), text(node.variable), *block_of(node)]
    if kind == "SLCustomUse":
        return ["displayable", line, None, texts(node.positional), text(node.variable), *block_of(node.block)]
    if kind in ("SLIf", "SLShowIf"):
        return [kind[2:].lower(), line, [[text(condition), *block_of(block)] for condition, block in node.entries]]
    if kind == "SLFor":
        rest = children(node)
        # Tuple patterns unpack in a leading python child.
        variable = text(node.variable)
        if variable == "_sl2_i":
            variable = text(node.children[0].code.source).removesuffix("=_sl2_i")
            rest = rest[1:]
        return ["for", line, variable, text(node.index_expression), text(node.expression), keywords(node), rest]
    if kind == "SLPython":
        return ["python", line, text(node.code.source)]
    if kind == "SLDefault":
        return ["default", line, text(node.variable), text(node.expression)]
    if kind == "SLUse":
        block = None if node.block is None else block_of(node.block)
        return ["use", line, text(node.target), arguments(node.args), text(node.id), text(node.variable), block]
    return [kind[2:].lower(), line]


def main() -> None:
    global munged

    sdk = os.path.abspath(sys.argv[1])
    boot(sdk)

    import renpy

    for path in script_files(renpy.config.commondir):
        run_early(parse(path)[0])

    for game in sys.argv[2:]:
        root = os.path.abspath(game)
        for path in script_files(root):
            munged = renpy.lexer.munge_filename(renpy.lexer.elide_filename(path))
            nodes, errors = parse(path)
            run_early(nodes)
            lines = [int(match.group(1)) for error in errors if (match := re.search(r"line (\d+)", error))]
            record = {"path": path, "root": root, "statements": statements(nodes, []), "errors": lines, "messages": errors}
            print(json.dumps(record))


main()
