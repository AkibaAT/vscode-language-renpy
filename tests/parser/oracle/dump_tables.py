"""Write the engine's grammar tables as JSON: dump_tables.py <sdk> <output>"""

from __future__ import annotations

import ast
import json
import os
import sys

from engine import boot, parse, run_early, script_files


def unprefixed(names, prefixes) -> list[str]:
    return sorted(
        name for name in names if not any(prefix and name.startswith(prefix) and name[len(prefix) :] in names for prefix in prefixes)
    )


def assigned(source: str) -> list[str]:
    """Public names that module-level Python binds."""
    found = []
    is_indented = source.lstrip("\n").startswith(" ")
    body = ast.parse(f"if True:\n{source}").body[0].body if is_indented else ast.parse(source).body
    for node in body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            found.append(node.name)
        elif isinstance(node, ast.Assign):
            found.extend(target.id for target in node.targets if isinstance(target, ast.Name))
    return [name for name in found if not name.startswith("_")]


def names(paths) -> dict[str, list[str]]:
    """Collects symbols defined by the engine's own scripts."""
    import renpy

    found = {"labels": set(), "screens": set(), "images": set(), "variables": set()}
    found["store"] = {"audio", *(name for name in vars(renpy.store) if not name.startswith("_"))}

    def variable(store: str, name: str) -> None:
        if store in ("store", "store.gui") and not name.startswith("_"):
            found["variables"].add(f"{store}.{name}".removeprefix("store."))
        found["store"].add((store + ".").split(".")[1] or name)

    def visit(node) -> None:
        kind = type(node).__name__
        if kind == "Label":
            found["labels"].add(node.name)
        elif kind == "Screen":
            found["screens"].add(node.screen.name)
        elif kind == "Image":
            found["images"].add(" ".join(node.imgname))
        elif kind in ("Define", "Default", "Transform"):
            variable(node.store, node.varname)
        elif kind in ("Python", "EarlyPython") and not node.hide:
            for name in assigned(node.code.source):
                variable(node.store, name)

    for path in paths:
        for node in parse(path)[0]:
            node.get_children(visit)
    return {key: sorted(value) for key, value in found.items()}


def obsolete() -> list[str]:
    """Collects obsolete displayables, manipulators, and ui widgets from the engine."""
    import renpy
    from renpy.display import im

    manipulators = {
        name for name, value in vars(im).items() if isinstance(value, type) and issubclass(value, im.ImageBase) and value.obsolete
    }
    manipulators |= {"Alpha", "Color", "Grayscale", "Sepia", "matrix", "ramp"}
    widgets = {name.lstrip("_") for name, value in vars(renpy.ui).items() if isinstance(value, renpy.ui.Wrapper)} | {"hotspot"}
    found = {f"im.{name}" for name in manipulators - {"ImageBase"}} | {f"ui.{name}" for name in widgets}
    return sorted(found | {"LiveComposite", "LiveCrop", "LiveTile", "Tooltip"})


def media_files(root: str) -> list[str]:
    """Files that scripts can load, under each name the loader accepts."""
    import renpy

    found = [os.path.relpath(os.path.join(base, name), root) for base, _dirs, names in os.walk(root) for name in names]
    for old, new in getattr(renpy.config, "renamed_files", {}).items():
        extension = os.path.splitext(old)[1]
        found.extend(os.path.splitext(name)[0] + extension for name in found[:] if name.lower() == new)
    return sorted(name.replace(os.sep, "/") for name in found if not name.endswith((".rpy", ".rpyc", ".rpym", ".rpymc", ".py", ".pyc")))


def conflicts() -> dict:
    """Extracts compound style/transform properties and their valid prefixes."""
    import renpy
    import renpy.sl2.slparser as sl

    known = sl.incompatible_props
    def is_prefixed(name: str, base: str) -> bool:
        if name == base or not name.endswith("_" + base):
            return False
        prefix = name.removesuffix(base)
        return set(known[name]) == {prefix + prop for prop in known[base]}

    styles = {name: sorted(other) for name, other in known.items() if not any(is_prefixed(name, base) for base in known)}
    prefixes = set()
    for name in known.keys() - styles.keys():
        base = max((base for base in styles if is_prefixed(name, base)), key=len)
        prefixes.add(name.removesuffix(base))
    return {
        "styles": styles,
        "prefixes": sorted(prefixes),
        "transforms": {name: sorted(other) for name, other in renpy.atl.incompatible_props.items()},
        "compatible": sorted(sorted(pair) for pair in renpy.atl.compatible_pairs),
    }


def main() -> None:
    sdk, output = os.path.abspath(sys.argv[1]), sys.argv[2]
    boot(sdk)

    import renpy
    import renpy.sl2.slparser as sl

    blocks = {}
    translatable = set()
    register = renpy.statements.register

    def capture(name, *args, **kwargs):
        blocks[name] = kwargs.get("block", False)
        if kwargs.get("translatable"):
            translatable.add(name)
        return register(name, *args, **kwargs)

    renpy.exports.register_statement = capture
    renpy.statements.register = capture

    # Game files parse against what common registers.
    for path in script_files(renpy.config.commondir):
        run_early(parse(path)[0])

    displayables = {}
    for name, parser in sorted(sl.statements.items()):
        if not isinstance(parser, (sl.DisplayableParser, sl.CustomParser)):
            continue
        clauses = set(parser.keyword.values())
        displayables[name] = {
            "positional": [clause.name for clause in parser.positional],
            "children": {0: 0, 1: 1}.get(parser.nchildren, "many"),
            "keywords": sorted({c.name for c in clauses if isinstance(c, sl.Keyword)}),
            "styles": sorted({c.name for c in clauses if isinstance(c, sl.Style)}),
            "prefixedStyles": sorted({(c.prefix, c.name) for c in clauses if isinstance(c, sl.PrefixStyle)}),
        }

    tables = {
        "engineVersion": ".".join(map(str, renpy.version_tuple[:3])),
        "stylePrefixes": list(sl.STYLE_PREFIXES),
        "styleProperties": unprefixed(renpy.style.prefixed_all_properties, sl.STYLE_PREFIXES),
        "atlProperties": sorted(renpy.atl.PROPERTIES),
        "atlWarpers": sorted(renpy.atl.warpers),
        "screenKeywords": sorted(sl.statements["screen"].keyword),
        "conflicts": conflicts(),
        "displayables": displayables,
        "statements": blocks,
        "translatableStatements": sorted(translatable),
        "names": names(script_files(renpy.config.commondir)),
        "obsolete": obsolete(),
        "files": media_files(renpy.config.commondir),
    }

    with open(output, "w", encoding="utf-8", newline="\n") as f:
        json.dump(tables, f, indent=2, sort_keys=True)
        f.write("\n")

    print(f"{len(displayables)} displayables, {len(blocks)} statements")


main()
