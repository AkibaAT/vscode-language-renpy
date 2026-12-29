"""Write the first release of every property and tag as JSON.

usage: dump_history.py <renpy repository> <output>
"""

from __future__ import annotations

import ast
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import types
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import MagicMock

RELEASE = re.compile(r"8\.\d+\.\d+\.\d{8}")
REAL_MODULES = ("renpy.sl2.slparser", "renpy.sl2.slproperties", "renpy.sl2.sldisplayables")
REGISTER = re.compile(r"renpy\.register_sl_(displayable|statement)\((?:.*\\\n)*.*")


class Stub(types.ModuleType):
    __path__ = []

    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        value = MagicMock(name=f"{self.__name__}.{name}")
        setattr(self, name, value)
        return value


class Finder:
    """Loads the screen language from source and stubs everything else."""

    def __init__(self, root: str) -> None:
        self.root = root

    def find_spec(self, name, path, target=None):
        if name.split(".")[0] not in ("renpy", "pygame", "pygame_sdl2"):
            return None
        if name in REAL_MODULES:
            return importlib.util.spec_from_file_location(name, os.path.join(self.root, *name.split(".")) + ".py")
        return importlib.util.spec_from_loader(name, self)

    def create_module(self, spec):
        return Stub(spec.name)

    def exec_module(self, module):
        if module.__name__ == "renpy.compat":
            module.__dict__.update(PY2=False, basestring=str, bchr=chr, bord=ord, pystr=str, tobytes=bytes, unicode=str)
            names = ("chr", "open", "range", "round", "str")
            module.__dict__.update({name: __builtins__.__dict__[name] for name in names})
            module.__all__ = [name for name in vars(module) if not name.startswith("_")]
        elif module.__name__ == "renpy.styledata.stylesets":
            module.proxy_properties = {}


def read(*path: str) -> str:
    with open(os.path.join(*path), encoding="utf-8-sig") as f:
        return f.read()


def assigned(source: str, name: str) -> ast.expr:
    for node in ast.parse(source).body:
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
        if any(isinstance(target, ast.Name) and target.id == name for target in targets):
            return node.value
    raise LookupError(name)


def keys(node: ast.expr) -> set[str]:
    return {item.arg for item in node.keywords} if isinstance(node, ast.Call) else {key.value for key in node.keys}


def atl_properties(root: str) -> set[str]:
    source = read(root, "renpy/display/transform.py")
    found = set(re.findall(r"^add_(?:gl_)?property\(\"(\w+)\"", source, re.M)) | keys(assigned(source, "ALIASES"))
    for block in re.findall(r"PROPERTIES\.update\((\{.*?\})\s*\)", source, re.S):
        found.update(re.findall(r'^\s*"(\w+)"\s*:', block, re.M))
    return found


def register_displayables(root: str, parser) -> None:
    """Runs the registrations that the engine's scripts contain."""
    register = types.SimpleNamespace(register_sl_displayable=parser.DisplayableParser, register_sl_statement=parser.CustomParser)
    for base, _dirs, names in os.walk(os.path.join(root, "renpy/common")):
        for name in names:
            if not name.endswith((".rpy", "_ren.py")):
                continue
            for match in REGISTER.finditer(read(base, name)):
                call = match[0].replace("\\\n", "")
                words = dict.fromkeys(re.findall(r"[A-Za-z_]\w*", call))
                eval(call, {**words, "many": "many", "renpy": register})


def extract(root: str, styles: str) -> dict:
    """Extracts grammar metadata for the Ren'Py release at the given directory."""
    sys.meta_path.insert(0, Finder(root))
    import renpy
    import renpy.atl

    atl = atl_properties(root)
    renpy.atl.PROPERTIES = dict.fromkeys(sorted(atl))

    import renpy.sl2.slparser as parser

    parser.init()
    import renpy.sl2.sldisplayables  # noqa: F401

    register_displayables(root, parser)
    if hasattr(parser, "statements"):
        statements = parser.statements.values()
    else:
        statements = getattr(parser, "all_statements", None) or parser.all_child_statements

    displayables = {}
    for statement in statements:
        if isinstance(statement, (parser.DisplayableParser, parser.CustomParser)):
            clauses = set(statement.keyword.values())
            displayables[statement.name] = sorted({getattr(clause, "prefix", "") + clause.name for clause in clauses if hasattr(clause, "name")})

    return {
        "atlProperties": sorted(atl),
        "styleProperties": sorted(keys(assigned(styles, "style_properties")) | keys(assigned(styles, "synthetic_properties"))),
        "textTags": sorted(keys(assigned(read(root, "renpy/text/extras.py"), "text_tags"))),
        "displayables": displayables,
    }


def grammar(repository: str, tag: str) -> dict:
    """Runs `extract` in an isolated subprocess for a single release."""

    def git(*arguments: str) -> bytes:
        return subprocess.run(["git", "-C", repository, *arguments], check=True, capture_output=True).stdout

    listed = git("ls-tree", "-r", "--name-only", tag, "module", "scripts").decode().split()
    styles = next(name for name in listed if name.endswith("/generate_styles.py"))
    with tempfile.TemporaryDirectory() as root:
        with tarfile.open(fileobj=io.BytesIO(git("archive", tag, "renpy", styles))) as archive:
            archive.extractall(root, filter="data")
        command = [sys.executable, __file__, "--extract", root, os.path.join(root, styles)]
        return json.loads(subprocess.run(command, check=True, stdout=subprocess.PIPE).stdout)


def grouped(first: dict[str, str]) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {}
    for name, release in sorted(first.items()):
        result.setdefault(release, []).append(name)
    return dict(sorted(result.items()))


def main() -> None:
    repository, output = sys.argv[1:]
    listed = subprocess.run(["git", "-C", repository, "tag"], check=True, capture_output=True, text=True).stdout.split()
    tags = {tuple(map(int, tag.split(".")[:3])): tag for tag in sorted(listed) if RELEASE.fullmatch(tag)}
    with ThreadPoolExecutor(6) as pool:
        releases = list(zip(sorted(tags), pool.map(lambda key: grammar(repository, tags[key]), sorted(tags))))

    base = releases[0][1]
    history: dict = {"atlProperties": {}, "styleProperties": {}, "textTags": {}, "displayables": {}}
    properties: dict[str, dict[str, str]] = {}
    displayable_base: dict[str, set[str]] = {name: set(props) for name, props in base["displayables"].items()}
    for key, tables in releases[1:]:
        release = ".".join(map(str, key))
        for table, first in history.items():
            for name in tables[table]:
                if name not in base[table]:
                    first.setdefault(name, release)
        for displayable, names in tables["displayables"].items():
            if displayable not in displayable_base:
                displayable_base[displayable] = set(names)
                continue
            for name in names:
                if name not in displayable_base[displayable]:
                    properties.setdefault(displayable, {}).setdefault(name, release)

    result: dict = {"newestRelease": ".".join(map(str, max(tags)))}
    for table, first in history.items():
        result[table] = grouped(first)
    result["displayableProperties"] = {name: grouped(first) for name, first in sorted(properties.items())}
    with open(output, "w", encoding="utf-8", newline="\n") as f:
        json.dump(result, f, indent=2)
        f.write("\n")
    print(f"{len(releases)} releases, {tags[max(tags)]} is the newest")


if sys.argv[1] == "--extract":
    json.dump(extract(sys.argv[2], read(sys.argv[3])), sys.stdout)
else:
    main()
