from __future__ import annotations

import importlib.util
import os
import sys
from types import SimpleNamespace


def boot(sdk: str) -> None:
    os.environ["SDL_AUDIODRIVER"] = "dummy"
    os.environ["SDL_VIDEODRIVER"] = "dummy"
    sys.path.insert(0, sdk)

    import renpy

    for name in ("renpy.error", "renpy.pygame", "pygame_sdl2"):
        if importlib.util.find_spec(name):
            importlib.import_module(name)
    pygame = sys.modules.get("renpy.pygame") or sys.modules["pygame_sdl2"]
    pygame.import_as_pygame()
    renpy.import_all()

    import renpy.sl2.slparser

    renpy.sl2.slparser.init()

    renpy.config.renpy_base = sdk
    renpy.config.commondir = os.path.join(sdk, "renpy", "common")
    renpy.config.basedir = sdk
    renpy.config.gamedir = sdk
    renpy.config.searchpath = [sdk]
    renpy.config.munge_in_strings = False
    renpy.config.early_developer = True
    renpy.game.args = SimpleNamespace(command="compile", compile=True)
    renpy.game.log = SimpleNamespace(mutated=DiscardingDict())
    renpy.game.script = Script()
    context = SimpleNamespace(init_phase=True)
    renpy.game.context = renpy.exports.context = lambda index=-1: context


class DiscardingDict(dict):
    def __setitem__(self, key, value):
        pass


class Script:
    def __init__(self) -> None:
        self.all_pyexpr = []
        self.all_pycode = []
        self.record_pycode = False
        self.bytecode_oldcache = {}
        self.bytecode_newcache = {}
        self.bytecode_dirty = False
        self.translator = SimpleNamespace(default_translates={})


def script_files(root: str) -> list[str]:
    found = []
    for base, _dirs, names in os.walk(root):
        found.extend(os.path.join(base, name) for name in names if name.endswith((".rpy", ".rpym", "_ren.py")))
    return sorted(found, key=lambda path: os.path.relpath(path, root))


def parse(path: str) -> tuple[list, list[str]]:
    """Parses a file and returns `(statements, error_messages)`."""
    import renpy.parser as parser

    del parser.parse_errors[:]
    try:
        nested = parser.group_logical_lines(parser.list_logical_lines(path))
    except parser.ParseError as error:
        return [], [error.message]

    statements = parser.parse_block(parser.Lexer(nested))
    if hasattr(parser, "release_deferred_errors"):
        parser.release_deferred_errors()
    return statements, list(parser.parse_errors)


def run_early(statements: list) -> None:
    import renpy

    for node in statements:
        if isinstance(node, renpy.ast.Init):
            run_early(node.block)
        elif isinstance(node, renpy.ast.EarlyPython):
            code = node.code
            try:
                code.bytecode = renpy.python.py_compile(code.source, code.mode, filename=node.filename, lineno=node.linenumber)
                node.early_execute()
            except Exception as error:
                print(f"python early at {node.filename}:{node.linenumber}: {error!r}", file=sys.stderr)
