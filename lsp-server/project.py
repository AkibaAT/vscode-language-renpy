from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
from typing import Any, NamedTuple

from .bootstrap import bootstrap, ensure_script

_BOOTSTRAP_LIMITATION_MESSAGES = {
    "module 'renpy' has no attribute 'sl2'",
}
_EXTERNAL_STATEMENTS = {
    "layeredimage",
}
_CACHE_VERSION = 2

# Extension lists and directory prefixes match the engine's launch-time
# asset scans in renpy/common/00images.rpy and 00audio.rpy.
_IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp", ".avif", ".svg")
_AUDIO_EXTENSIONS = (".wav", ".mp2", ".mp3", ".ogg", ".opus", ".flac")
_FONT_EXTENSIONS = (".ttf", ".otf", ".ttc")
_MOVIE_EXTENSIONS = (".webm", ".mkv", ".avi", ".ogv", ".mpg", ".mp4")
_ASSET_EXTENSIONS = _IMAGE_EXTENSIONS + _AUDIO_EXTENSIONS + _FONT_EXTENSIONS + _MOVIE_EXTENSIONS
_IMAGE_DIR_PREFIX = "images/"
_AUDIO_DIR_PREFIX = "audio/"

# The name argument of a register_statement call, passed either positionally
# or by keyword, and often on its own line below the opening parenthesis.
_REGISTER_STATEMENT_RE = re.compile(
    r'renpy\.register_statement\s*\(\s*(?:name\s*=\s*)?(["\'])([^"\'\n]*)\1'
)

# A bare name, optionally reached through stores: ``music.theme``. Anything
# with a call, subscript or operator in it is not statically resolvable.
_DOTTED_NAME_RE = re.compile(r"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*")

_NUMBER_RE = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)")

# Names bound by python code, so a value held in one is not mistaken for
# an undefined name.
_ASSIGNMENT_RE = re.compile(r"^[ \t]*(?:for[ \t]+)?([A-Za-z_]\w*)[ \t]*(?:=[^=]|in[ \t])", re.MULTILINE)

# A quoted string naming an asset file, in any script source. Strings with
# interpolation or escapes are skipped; those paths are not statically known.
_PATH_STRING_RE = re.compile(
    r'["\']([^"\'\\\n\[\{]+\.(?:' + "|".join(ext.lstrip(".") for ext in _ASSET_EXTENSIONS) + r'))["\']',
    re.IGNORECASE,
)


def _auto_asset_name(rel_path: str) -> str:
    """Map a file path to its auto-defined name: the lowercased basename
    without extension, with any @-oversampling suffix removed."""
    base = os.path.splitext(os.path.basename(rel_path))[0].lower()
    return base.partition("@")[0]


def _partition_parse_errors(errors: list[str], source: str) -> tuple[list[str], list[str]]:
    real_errors: list[str] = []
    limitations: list[str] = []
    lines = source.splitlines()

    for error in errors:
        first_line = error.split("\n", 1)[0]
        if first_line in _BOOTSTRAP_LIMITATION_MESSAGES:
            limitations.append(error)
            continue

        match = re.search(r"line (\d+)", first_line)
        line = int(match.group(1)) if match else 0
        statement = lines[line - 1].lstrip().split(None, 1)[0].rstrip(":") if 0 < line <= len(lines) else ""
        if first_line.endswith("expected statement.") and statement in _EXTERNAL_STATEMENTS:
            limitations.append(error)
        else:
            real_errors.append(error)

    return real_errors, limitations


_DOC_SECTION_RE = re.compile(r"^(Args|Arguments|Keyword Args|Keyword Arguments)\s*:$")
_DOC_ARGUMENT_RE = re.compile(r"^(\w+)\s*(?:\(([^)]*)\))?\s*:\s*(.*)$")


def _parse_docstring(text: str) -> dict[str, Any]:
    """Read a Google-style docstring into a statement's syntax.

    ``Args:`` are what the statement takes positionally and ``Keyword
    Args:`` are its named arguments — the same distinction the statement's
    own grammar makes."""
    summary: list[str] = []
    positional: list[dict[str, Any]] = []
    keywords: dict[str, dict[str, Any]] = {}

    section: str | None = None
    entry: dict[str, Any] | None = None

    for raw in text.split("\n"):
        line = raw.strip()

        header = _DOC_SECTION_RE.match(line)
        if header:
            section = "keywords" if header.group(1).startswith("Keyword") else "positional"
            entry = None
            continue

        if section is None:
            if line:
                summary.append(line)
            continue

        if not line:
            entry = None
            continue

        argument = _DOC_ARGUMENT_RE.match(line)
        if argument:
            name, kind, description = argument.groups()
            entry = {"name": name, "type": (kind or "").strip(), "doc": description.strip()}
            if section == "keywords":
                keywords[name] = entry
            else:
                positional.append(entry)
        elif entry is not None:
            # A wrapped description continues the argument above it.
            entry["doc"] = f"{entry['doc']} {line}".strip()

    return {
        "summary": " ".join(summary),
        "positional": positional,
        "keywords": keywords,
    }


def statement_signature(name: str) -> dict[str, Any] | None:
    """The syntax a statement documents for itself.

    A creator-defined statement declares nothing the engine records, so its
    parse function's docstring is where its arguments are described. Where
    there is none the syntax has to be inferred instead."""
    import inspect

    try:
        import renpy.statements

        callbacks = renpy.statements.registry.get(tuple(name.split()))
    except Exception:  # noqa: BLE001
        return None

    if not isinstance(callbacks, dict):
        return None

    try:
        text = inspect.getdoc(callbacks.get("parse"))
    except Exception:  # noqa: BLE001
        return None

    if not text:
        return None

    signature = _parse_docstring(text)
    if not signature["positional"] and not signature["keywords"]:
        return None
    return signature


def declared_positional(name: str) -> list[dict[str, Any]]:
    """The positional arguments a statement documents, in order."""
    positional = (statement_signature(name) or {}).get("positional") or []
    return [entry for entry in positional if isinstance(entry, dict)]


def argument_tokens(line: str, name_length: int) -> list[str]:
    """The argument words of a statement line, without the name.

    A statement that opens a block ends its header with a colon, which is
    punctuation rather than part of the last argument."""
    tokens = line.split()[name_length:]
    if tokens and tokens[-1].endswith(":"):
        tokens[-1] = tokens[-1][:-1]
        if not tokens[-1]:
            tokens.pop()
    return tokens


def entry_store(index: "ProjectIndex", entry: dict[str, Any]) -> str | None:
    """The store an argument's documented type names, when the project has
    one by that name. Otherwise the type is an ordinary type name."""
    kind = entry.get("store") or entry.get("type")
    if kind and index.namespace_members(str(kind)):
        return str(kind)
    return None


def _qualified_name(store: str, varname: str) -> str:
    """The name a script writes to reach a variable.

    ``define music.theme = ...`` lands in the store named ``store.music``,
    but scripts address it as ``music.theme``: the default store is the
    implicit root and is never spelled out."""
    namespace = store[len("store."):] if store.startswith("store.") else ""
    return f"{namespace}.{varname}" if namespace else varname


def _string_literal(expression: str) -> str | None:
    """Return the value of a plain quoted string expression, or None."""
    m = re.fullmatch(r"\s*(['\"])(.*)\1\s*", expression)
    if m and "\\" not in m.group(2):
        return m.group(2)
    return None


def _parse_recovered(path: str, content: str | None) -> Any:
    """Parse like the engine, but keep the statements that did parse even
    when some fail: the parser recovers per statement, so one failing
    screen or unknown statement doesn't cost the file's other symbols.
    Failures are still recorded in renpy.parser.parse_errors."""
    import renpy.ast
    import renpy.parser

    try:
        lines = renpy.parser.list_logical_lines(path, content, 1)
        nested = renpy.parser.group_logical_lines(lines)
    except renpy.parser.ParseError as e:
        renpy.parser.parse_errors.append(e.message)
        return None

    rv = renpy.parser.parse_block(renpy.parser.Lexer(nested))

    if rv:
        linenumber = max(i[1] for i in lines) + 1
        rv.append(renpy.ast.Return((rv[-1].filename, linenumber), None))

    return rv


def _execute_early_block(node: Any) -> None:
    """Run a ``python early`` block so the statements it registers
    (play, pause, ...) are known when later files parse."""
    import renpy.python

    code = node.code
    try:
        if code.bytecode is None:
            code.bytecode = renpy.python.py_compile(
                code.source,
                code.mode,
                filename=code.filename,
                lineno=code.linenumber,
                py=code.py,
                hashcode=code.hashcode,
                column=code.col_offset,
            )
        node.early_execute()
    except Exception:  # noqa: BLE001, S110
        # An early block may touch engine subsystems the bootstrap doesn't
        # provide; the statements it would register simply stay unknown.
        pass


def child_blocks(node: Any) -> list[list[Any]]:
    """Return the statement blocks nested directly beneath an AST node."""
    cls_name = type(node).__name__
    result: list[list[Any]] = []

    if cls_name == "Menu":
        for _label, _condition, block in getattr(node, "items", ()) or ():
            if block:
                result.append(block)
    elif cls_name == "If":
        for _condition, block in getattr(node, "entries", ()) or ():
            if block:
                result.append(block)
    elif cls_name in (
        "Label",
        "Init",
        "While",
        "Translate",
        "TranslateBlock",
        "TranslateEarlyBlock",
        "UserStatement",
    ):
        block = getattr(node, "block", None)
        if block:
            result.append(block)

    return result


def _screen_use_sites(screen: Any) -> dict[str, list[int]]:
    """Map every statically-named SL2 ``use`` target inside a screen to
    the source lines it appears on."""
    sites: dict[str, list[int]] = {}
    pending = [screen]

    while pending:
        node = pending.pop()

        if type(node).__name__ == "SLUse":
            target = getattr(node, "target", None)
            location = getattr(node, "location", None)
            if isinstance(target, str) and location and len(location) >= 2:
                sites.setdefault(target, []).append(location[1])

        children = getattr(node, "children", None)
        if children:
            pending.extend(reversed(children))

        for entry in reversed(getattr(node, "entries", None) or ()):
            if len(entry) >= 2:
                pending.append(entry[1])

        block = getattr(node, "block", None)
        if block is not None:
            pending.append(block)

    return sites


def screen_use_lines(screen: Any, name: str) -> list[int]:
    """Return the source lines of static SL2 ``use name`` statements."""
    hits: list[int] = []
    pending = [screen]

    while pending:
        node = pending.pop()
        cls_name = type(node).__name__

        if cls_name == "SLUse" and getattr(node, "target", None) == name:
            location = getattr(node, "location", None)
            if location and len(location) >= 2:
                hits.append(location[1])

        children = getattr(node, "children", None)
        if children:
            pending.extend(reversed(children))

        for entry in reversed(getattr(node, "entries", None) or ()):
            if len(entry) >= 2:
                pending.append(entry[1])

        block = getattr(node, "block", None)
        if block is not None:
            pending.append(block)

    return hits


class Symbol(NamedTuple):
    name: str
    kind: str
    filename: str
    linenumber: int
    detail: str = ""


class ProjectIndex:
    def __init__(self) -> None:
        self.symbols: dict[str, list[Symbol]] = {}
        self.labels: dict[str, Symbol] = {}
        self.screens: dict[str, Symbol] = {}
        self.transforms: dict[str, Symbol] = {}
        self.images: dict[str, Symbol] = {}
        self.defines: dict[str, Symbol] = {}
        self.defaults: dict[str, Symbol] = {}
        self.styles: dict[str, Symbol] = {}
        self.characters: dict[str, Symbol] = {}
        self.files: dict[str, list[Any]] = {}
        self.parse_errors: dict[str, list[str]] = {}
        self.parse_limitations: dict[str, list[str]] = {}
        self.translatable_strings: dict[str, list[tuple[str, int]]] = {}
        self.translate_blocks: dict[str, dict[str, tuple[str, int]]] = {}
        self.asset_refs: list[tuple[str, str, int]] = []
        self.screen_uses: dict[str, dict[str, list[int]]] = {}
        # Creator-defined statements, read from their register_statement
        # call sites: full name -> declaration, plus the first words the
        # tokenizer needs to style them.
        self.custom_statements: dict[str, Symbol] = {}
        self.custom_statement_words: set[str] = set()
        # filename -> (line, message) reported by a statement's own lint.
        self.lint_warnings: dict[str, list[tuple[int, str]]] = {}
        # statement name -> the expressions its call sites pass first. A
        # creator-defined statement states nothing about what it accepts,
        # so its own use is the only description of the argument.
        self.statement_arguments: dict[str, set[str]] = {}
        # Statements whose block carries settings rather than script,
        # proven by a call site opening a block line with a documented
        # keyword. The random statement's block holds say statements, and
        # reading that as settings would condemn every line in it.
        self.settings_blocks: set[str] = set()
        # filename -> names bound by python code in it. Kept per file
        # because a loop variable in one screen says nothing about what is
        # in scope in another.
        self.assigned_names: dict[str, set[str]] = {}
        # The on-disk media listing, refreshed by Project.refresh_media().
        self.media_files: set[str] = set()
        self.auto_images: dict[str, str] = {}
        self.audio_names: dict[str, str] = {}
        self.common_media_files: set[str] = set()

    def add(self, sym: Symbol) -> None:
        self.symbols.setdefault(sym.name, []).append(sym)

    def namespace_members(self, namespace: str) -> list[str]:
        """Qualified names the project defines inside a store."""
        prefix = namespace + "."
        return sorted(
            name
            for name in (*self.defines, *self.defaults)
            if name.startswith(prefix) and "." not in name[len(prefix):]
        )

    def lookup(self, name: str) -> Symbol | None:
        if name in self.labels:
            return self.labels[name]
        if name in self.screens:
            return self.screens[name]
        if name in self.transforms:
            return self.transforms[name]
        if name in self.images:
            return self.images[name]
        if name in self.defines:
            return self.defines[name]
        if name in self.defaults:
            return self.defaults[name]
        if name in self.characters:
            return self.characters[name]
        if name in self.styles:
            return self.styles[name]
        syms = self.symbols.get(name)
        if syms:
            return syms[0]
        # Last, so a variable that merely shares a statement's name still
        # resolves to the variable.
        if name in self.custom_statements:
            return self.custom_statements[name]
        return None

    def all_names(self) -> list[str]:
        seen: set[str] = set()
        result: list[str] = []
        for d in (self.labels, self.screens, self.transforms, self.images,
                  self.defines, self.defaults, self.characters, self.styles):
            for name in d:
                if name not in seen:
                    seen.add(name)
                    result.append(name)
        return result


class Project:
    def __init__(self, renpy_base: str, gamedir: str) -> None:
        self.renpy_base = renpy_base
        self.gamedir = gamedir
        self.index = ProjectIndex()
        self._bootstrapped = False

    def ensure_bootstrap(self) -> None:
        if not self._bootstrapped:
            bootstrap(self.renpy_base, self.gamedir)
            ensure_script()
            self._bootstrapped = True

    def scan_all(self) -> ProjectIndex:
        self.ensure_bootstrap()

        self.index = ProjectIndex()
        script = ensure_script()
        script.translator.default_translates.clear()
        script.serial = 0

        rpy_files = self._find_rpy_files()
        for path in rpy_files:
            self._parse_file(path)

        # Linting waits for the whole project: whether a statement's block
        # carries settings or script is decided from all of its call sites,
        # not just the ones in the file being parsed.
        for rel, stmts in self.index.files.items():
            if not rel.startswith("common/"):
                self._lint_user_statements(stmts, rel)

        self.refresh_media()
        self._save_cache()
        return self.index

    def refresh_media(self) -> None:
        """Rebuild the media listing and the auto-defined name maps the
        engine derives from the images/ and audio/ directories."""
        def walk_assets(base: str) -> set[str]:
            found: set[str] = set()
            for root, dirs, files in os.walk(base):
                dirs[:] = [d for d in dirs if not d.startswith(".")]
                for fn in files:
                    if fn.lower().endswith(_ASSET_EXTENSIONS):
                        found.add(os.path.relpath(os.path.join(root, fn), base).replace("\\", "/"))
            return found

        media = walk_assets(self.gamedir)

        auto_images: dict[str, str] = {}
        audio_names: dict[str, str] = {}
        for rel in sorted(media):
            if rel.startswith(_IMAGE_DIR_PREFIX) and rel.lower().endswith(_IMAGE_EXTENSIONS):
                auto_images.setdefault(_auto_asset_name(rel), rel)
            elif rel.startswith(_AUDIO_DIR_PREFIX) and rel.lower().endswith(_AUDIO_EXTENSIONS):
                audio_names.setdefault(_auto_asset_name(rel), rel)

        self.index.media_files = media
        self.index.auto_images = auto_images
        self.index.audio_names = audio_names
        # The engine's loader searchpath includes renpy/common, so files
        # there (e.g. the DejaVu fonts) resolve for any project.
        commondir = os.path.join(self.renpy_base, "renpy", "common")
        self.index.common_media_files = walk_assets(commondir) if os.path.isdir(commondir) else set()

    def _cache_path(self) -> str:
        return os.path.join(self.gamedir, "cache", "lsp_index.json")

    def _cache_fingerprint(self) -> str:
        rpy_files = self._find_rpy_files()
        h = hashlib.md5()
        for path in rpy_files:
            try:
                st = os.stat(path)
                h.update(f"{path}:{st.st_mtime_ns}".encode())
            except OSError:
                pass
        return h.hexdigest()

    def _try_load_cache(self) -> bool:
        cache_path = self._cache_path()
        if not os.path.exists(cache_path):
            return False

        try:
            with open(cache_path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError):
            return False

        if data.get("version") != _CACHE_VERSION:
            return False
        if data.get("fingerprint") != self._cache_fingerprint():
            return False

        index = ProjectIndex()
        for kind, collection in [
            ("labels", index.labels),
            ("screens", index.screens),
            ("transforms", index.transforms),
            ("images", index.images),
            ("defines", index.defines),
            ("defaults", index.defaults),
            ("styles", index.styles),
            ("characters", index.characters),
        ]:
            for name, sym_data in data.get(kind, {}).items():
                sym = Symbol(*sym_data)
                collection[name] = sym
                # A symbol may appear in several collections; record it once.
                if sym not in index.symbols.get(sym.name, ()):
                    index.add(sym)

        index.parse_errors = data.get("parse_errors", {})
        index.parse_limitations = data.get("parse_limitations", {})
        index.screen_uses = data.get("screen_uses", {})
        for filename in index.screen_uses:
            index.files.setdefault(filename, [])
        for sym in index.screens.values():
            index.files.setdefault(sym.filename, [])
        self.index = index
        return True

    def _save_cache(self) -> None:
        cache_path = self._cache_path()
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)

        def serialize_collection(d: dict[str, Symbol]) -> dict[str, list[Any]]:
            return {name: list(sym) for name, sym in d.items()}

        data = {
            "version": _CACHE_VERSION,
            "fingerprint": self._cache_fingerprint(),
            "labels": serialize_collection(self.index.labels),
            "screens": serialize_collection(self.index.screens),
            "transforms": serialize_collection(self.index.transforms),
            "images": serialize_collection(self.index.images),
            "defines": serialize_collection(self.index.defines),
            "defaults": serialize_collection(self.index.defaults),
            "styles": serialize_collection(self.index.styles),
            "characters": serialize_collection(self.index.characters),
            "parse_errors": self.index.parse_errors,
            "parse_limitations": self.index.parse_limitations,
            "screen_uses": self.index.screen_uses,
        }

        try:
            with open(cache_path, "w", encoding="utf-8") as f:
                json.dump(data, f)
        except OSError:
            pass

    def prescan_statements(self) -> None:
        """Collect creator-defined statement names straight from their
        register_statement call sites.

        The runtime registry only fills once the ``python early`` blocks
        run as part of the full scan. These names are wanted before that:
        the static grammar cannot know them, so until something supplies
        them a creator-defined statement is styled as unmatched text."""
        for path in self._find_rpy_files():
            try:
                with open(path, "r", encoding="utf-8") as source_file:
                    content = source_file.read()
            except OSError:
                continue
            if "register_statement" not in content:
                continue
            self._collect_custom_statements(content, self._elide(path))

    def _collect_custom_statements(self, content: str, filename: str) -> None:
        for m in _REGISTER_STATEMENT_RE.finditer(content):
            name = m.group(2).strip()
            if not name:
                # The empty name registers the default statement.
                continue
            lineno = content[:m.start()].count("\n") + 1
            # Later registrations win, matching renpy.statements.register.
            self.index.custom_statements[name] = Symbol(name, "statement", filename, lineno)
            self.index.custom_statement_words.add(name.split()[0])

    def _lint_user_statements(self, stmts: list[Any], filename: str) -> None:
        """Run each creator-defined statement's own ``lint`` callback.

        This is the check the engine performs in its lint pass: the
        statement is the only thing that knows what its arguments mean,
        and it reports through the error-handler stack.

        Only statements the game itself registers are linted. The engine's
        own statements check against registries that a running game fills
        — loaded screens, registered audio channels — which an index built
        from source alone does not have, so their reports are noise."""
        import renpy.exports

        warnings: list[tuple[int, str]] = []
        line = 0

        def collect(msg: Any) -> None:
            warnings.append((line, str(msg)))

        def game_defined(node: Any) -> bool:
            parsed = getattr(node, "parsed", None)
            if not isinstance(parsed, tuple) or not parsed:
                return False
            name = parsed[0]
            name = " ".join(name) if isinstance(name, tuple) else str(name)
            sym = self.index.custom_statements.get(name)
            return sym is not None and not sym.filename.startswith("common/")

        def walk(nodes: list[Any]) -> None:
            nonlocal line
            for node in nodes:
                if type(node).__name__ == "UserStatement" and game_defined(node):
                    line = node.linenumber
                    renpy.exports.push_error_handler(collect)
                    try:
                        node.call("lint")
                    except Exception:  # noqa: BLE001, S110 - a statement's lint may reach for runtime state
                        pass
                    finally:
                        renpy.exports.pop_error_handler()

                    unknown = self._unknown_statement_argument(node)
                    if unknown:
                        warnings.append((node.linenumber, unknown))

                    parsed = getattr(node, "parsed", None)
                    statement = " ".join(parsed[0]) if isinstance(parsed, tuple) and parsed else ""
                    warnings.extend(self._bad_arguments(node, statement, filename))
                for block in child_blocks(node):
                    walk(block)

        walk(stmts)

        if warnings:
            self.index.lint_warnings[filename] = warnings
        else:
            self.index.lint_warnings.pop(filename, None)

    def reparse_file(self, path: str, content: str | None = None) -> None:
        self.ensure_bootstrap()

        rel = self._elide(path)
        self.index.lint_warnings.pop(rel, None)
        self.index.assigned_names.pop(rel, None)
        for name in [n for n, sym in self.index.custom_statements.items() if sym.filename == rel]:
            del self.index.custom_statements[name]
        self.index.parse_errors.pop(rel, None)
        self.index.parse_limitations.pop(rel, None)
        self.index.files.pop(rel, None)
        self.index.screen_uses.pop(rel, None)
        self.index.asset_refs = [entry for entry in self.index.asset_refs if entry[1] != rel]

        for identifier in list(self.index.translatable_strings):
            locations = [location for location in self.index.translatable_strings[identifier] if location[0] != rel]
            if locations:
                self.index.translatable_strings[identifier] = locations
            else:
                del self.index.translatable_strings[identifier]

        for language in list(self.index.translate_blocks):
            self.index.translate_blocks[language] = {
                identifier: location
                for identifier, location in self.index.translate_blocks[language].items()
                if location[0] != rel
            }
            if not self.index.translate_blocks[language]:
                del self.index.translate_blocks[language]

        script = ensure_script()
        script.translator.default_translates = {
            identifier: node
            for identifier, node in script.translator.default_translates.items()
            if self._elide(getattr(node, "filename", "")) != rel
        }

        for collection in (self.index.labels, self.index.screens,
                           self.index.transforms, self.index.images,
                           self.index.defines, self.index.defaults,
                           self.index.characters, self.index.styles):
            to_remove = [k for k, v in collection.items() if v.filename == rel]
            for k in to_remove:
                del collection[k]

        for name in list(self.index.symbols):
            self.index.symbols[name] = [s for s in self.index.symbols[name] if s.filename != rel]
            if not self.index.symbols[name]:
                del self.index.symbols[name]

        self._parse_file(path, content)

        # The full scan lints as a pass of its own once every file is in;
        # a single file re-read has to lint itself, or its warnings would
        # be dropped by the purge above and never come back.
        stmts = self.index.files.get(rel)
        if stmts and not rel.startswith("common/"):
            self._lint_user_statements(stmts, rel)

    def _find_rpy_files(self) -> list[str]:
        result: list[str] = []

        # Common is scanned first, mirroring the engine's load order: its
        # ``python early`` blocks register statements (play, pause, ...) that
        # game scripts use, and game symbols override common ones.
        for search_dir in [os.path.join(self.renpy_base, "renpy", "common"), self.gamedir]:
            if not os.path.isdir(search_dir):
                continue
            found: list[str] = []
            for root, dirs, files in os.walk(search_dir):
                dirs[:] = [d for d in dirs if not d.startswith(".")]
                for fn in files:
                    if fn.endswith((".rpy", ".rpym", "_ren.py")):
                        found.append(os.path.join(root, fn))
            # The engine loads script files in lexicographic order of
            # their names, letting a file register statements used by any
            # file sorting after it. The sort spans the whole tree, not
            # each directory, to keep that contract.
            found.sort(key=lambda p: os.path.relpath(p, search_dir).replace("\\", "/"))
            result.extend(found)

        return result

    def _elide(self, path: str) -> str:
        path = path.replace("\\", "/")
        gamedir = self.gamedir.replace("\\", "/").rstrip("/") + "/"
        commondir = os.path.join(self.renpy_base, "renpy", "common").replace("\\", "/").rstrip("/") + "/"

        if path.startswith(gamedir):
            return path[len(gamedir):]
        if path.startswith(commondir):
            return "common/" + path[len(commondir):]
        return os.path.basename(path)

    def _parse_file(self, path: str, content: str | None = None) -> None:
        import renpy.parser

        renpy.parser.parse_errors.clear()
        ensure_script()

        rel = self._elide(path)
        if content is None:
            try:
                with open(path, "r", encoding="utf-8") as source_file:
                    source = source_file.read()
            except OSError:
                source = ""
        else:
            source = content

        # Quoted asset paths count as references wherever they appear —
        # screens, gui defines, python — independent of parseability. Only
        # game files matter; common's own asset usage is not the project's.
        if not rel.startswith("common/"):
            self._collect_path_strings(source, rel)

        if "register_statement" in source:
            self._collect_custom_statements(source, rel)

        try:
            stmts = _parse_recovered(path, content)
        except Exception as e:  # noqa: BLE001 - parser failures must become diagnostics
            errors, limitations = _partition_parse_errors([*renpy.parser.parse_errors, str(e)], source)
            if errors:
                self.index.parse_errors[rel] = errors
            if limitations:
                self.index.parse_limitations[rel] = limitations
            self._scan_screens_fallback(path, content, rel)
            return

        if renpy.parser.parse_errors:
            errors, limitations = _partition_parse_errors(list(renpy.parser.parse_errors), source)
            if errors:
                self.index.parse_errors[rel] = errors
            if limitations:
                self.index.parse_limitations[rel] = limitations
            self._scan_screens_fallback(path, content, rel)

        if stmts:
            script = ensure_script()
            script.assign_names(stmts, rel)
            import renpy.script
            import renpy.translation

            renpy.translation.restructure(stmts)
            for node in renpy.script.collapse_stmts(stmts):
                node_cls = type(node).__name__
                if node_cls in ("Translate", "TranslateSay") and getattr(node, "language", None) is None:
                    script.translator.default_translates[node.identifier] = node
                elif node_cls == "EarlyPython":
                    _execute_early_block(node)
            self.index.files[rel] = stmts
            self._walk_stmts(stmts, rel)

    def _scan_screens_fallback(self, path: str, content: str | None, rel: str) -> None:
        if content is None:
            try:
                with open(path, "r", encoding="utf-8") as f:
                    content = f.read()
            except OSError:
                return

        self.index.files.setdefault(rel, [])

        for m in re.finditer(r"^\s*screen\s+(\w+)", content, re.MULTILINE):
            name = m.group(1)
            lineno = content[:m.start()].count("\n") + 1
            sym = Symbol(name, "screen", rel, lineno)
            self.index.screens[name] = sym
            self.index.add(sym)

        uses: dict[str, list[int]] = {}
        for m in re.finditer(r"^\s*use\s+([A-Za-z_]\w*)\b", content, re.MULTILINE):
            name = m.group(1)
            if name == "expression":
                continue
            lineno = content[:m.start()].count("\n") + 1
            uses.setdefault(name, []).append(lineno)
        if uses:
            self.index.screen_uses[rel] = uses

    def _walk_stmts(self, stmts: list[Any], filename: str) -> None:
        for node in stmts:
            self._visit_node(node, filename)

    def _visit_node(self, node: Any, filename: str) -> None:
        cls_name = type(node).__name__

        if cls_name == "Label":
            # ``call x from _call_y`` defines a synthetic return-site
            # label for save compatibility; it is not a navigation
            # target.
            if not node.name.startswith("_call_"):
                sym = Symbol(node.name, "label", filename, node.linenumber)
                self.index.labels[node.name] = sym
                self.index.add(sym)

        elif cls_name == "Screen":
            screen = node.screen
            name = getattr(screen, "name", None) or getattr(node, "name", None)
            if name:
                sym = Symbol(name, "screen", filename, node.linenumber)
                self.index.screens[name] = sym
                self.index.add(sym)
            for target, lines in _screen_use_sites(screen).items():
                self.index.screen_uses.setdefault(filename, {}).setdefault(target, []).extend(lines)

        elif cls_name == "Transform":
            name = node.varname
            if name:
                sym = Symbol(name, "transform", filename, node.linenumber)
                self.index.transforms[name] = sym
                self.index.add(sym)

        elif cls_name == "Image":
            name = " ".join(node.imgname) if isinstance(node.imgname, tuple) else str(node.imgname)
            if name:
                sym = Symbol(name, "image", filename, node.linenumber)
                self.index.images[name] = sym
                self.index.add(sym)
                first = node.imgname[0] if isinstance(node.imgname, tuple) else name
                if first not in self.index.images:
                    self.index.images[first] = sym
            source = getattr(getattr(node, "code", None), "source", None)
            literal = _string_literal(source) if isinstance(source, str) else None
            # The engine treats a string with a dot as a filename; without one
            # it names another image.
            if literal is not None and "." in literal:
                self.index.asset_refs.append((literal, filename, node.linenumber, "file"))

        elif cls_name == "Define":
            name = node.varname
            full = _qualified_name(getattr(node, "store", "store"), name)
            code_text = getattr(node.code, "source", "") if hasattr(node, "code") else ""
            detail = code_text[:80] if code_text else ""
            sym = Symbol(full, "define", filename, node.linenumber, detail)
            self.index.defines[full] = sym
            self.index.add(sym)
            if "Character(" in code_text:
                self.index.characters[full] = sym

        elif cls_name == "Default":
            name = node.varname
            full = _qualified_name(getattr(node, "store", "store"), name)
            code_text = getattr(node.code, "source", "") if hasattr(node, "code") else ""
            detail = code_text[:80] if code_text else ""
            sym = Symbol(full, "default", filename, node.linenumber, detail)
            self.index.defaults[full] = sym
            self.index.add(sym)
            if "Character(" in code_text:
                self.index.characters[full] = sym

        elif cls_name in ("Python", "EarlyPython"):
            self._collect_assigned_names(getattr(getattr(node, "code", None), "source", "") or "", filename)

        elif cls_name == "Style":
            name = node.style_name
            if name:
                sym = Symbol(name, "style", filename, node.linenumber)
                self.index.styles[name] = sym
                self.index.add(sym)

        elif cls_name == "Translate":
            language = getattr(node, "language", None)
            identifier = getattr(node, "identifier", None)
            if language and identifier:
                self.index.translate_blocks.setdefault(language, {})[identifier] = (filename, node.linenumber)
            elif identifier:
                self.index.translatable_strings.setdefault(identifier, []).append((filename, node.linenumber))

        elif cls_name == "TranslateBlock":
            language = getattr(node, "language", None)
            identifier = getattr(node, "identifier", None)
            if language and identifier:
                self.index.translate_blocks.setdefault(language, {})[identifier] = (filename, node.linenumber)

        elif cls_name == "TranslateSay":
            what = getattr(node, "what", None)
            identifier = getattr(node, "identifier", None)
            language = getattr(node, "language", None)
            if identifier and language:
                self.index.translate_blocks.setdefault(language, {})[identifier] = (filename, node.linenumber)
            elif identifier and what and isinstance(what, str):
                self.index.translatable_strings.setdefault(identifier, []).append((filename, node.linenumber))

        elif cls_name == "Say":
            what = getattr(node, "what", None)
            if what and isinstance(what, str):
                identifier = getattr(node, "identifier", None)
                if identifier:
                    self.index.translatable_strings.setdefault(identifier, []).append((filename, node.linenumber))

        elif cls_name == "UserStatement":
            self._collect_user_statement_assets(node, filename)
            self._collect_statement_argument(node)

        elif cls_name == "Show" or cls_name == "Scene":
            self._collect_show_assets(node, filename)

        elif cls_name == "Testcase":
            name = getattr(node, "name", None)
            if name:
                sym = Symbol(name, "testcase", filename, node.linenumber)
                self.index.add(sym)

        for block in child_blocks(node):
            self._walk_stmts(block, filename)

    def _collect_path_strings(self, source: str, filename: str) -> None:
        for lineno, line in enumerate(source.split("\n"), start=1):
            for m in _PATH_STRING_RE.finditer(line):
                self.index.asset_refs.append((m.group(1), filename, lineno, "file"))

    @staticmethod
    def _statement_name_and_first_argument(node: Any) -> tuple[str, str] | None:
        """The statement's name and the expression written after it."""
        parsed = getattr(node, "parsed", None)
        if not isinstance(parsed, tuple) or not parsed or not isinstance(parsed[0], tuple):
            return None

        name = " ".join(parsed[0])
        rest = argument_tokens(getattr(node, "line", "") or "", len(parsed[0]))
        if not rest:
            return None
        return name, rest[0]

    def _collect_statement_argument(self, node: Any) -> None:
        found = self._statement_name_and_first_argument(node)
        if found is not None:
            name, argument = found
            if _DOTTED_NAME_RE.fullmatch(argument):
                self.index.statement_arguments.setdefault(name, set()).add(argument)

        self._note_settings_block(node)

    def _note_settings_block(self, node: Any) -> None:
        """Record that a statement's block carries settings, once any of its
        call sites opens a block line with a keyword the statement
        documents."""
        parsed = getattr(node, "parsed", None)
        if not isinstance(parsed, tuple) or not parsed or not isinstance(parsed[0], tuple):
            return

        name = " ".join(parsed[0])
        if name in self.index.settings_blocks:
            return

        keywords = (statement_signature(name) or {}).get("keywords") or {}
        if not keywords:
            return

        for entry in getattr(node, "block", None) or []:
            first = (getattr(entry, "text", "") or "").split()[:1]
            if first and first[0] in keywords:
                self.index.settings_blocks.add(name)
                return

    def _collect_assigned_names(self, source: str, filename: str) -> None:
        names = self.index.assigned_names.setdefault(filename, set())
        for match in _ASSIGNMENT_RE.finditer(source):
            names.add(match.group(1))

    def _resolves(self, value: str, filename: str) -> bool:
        """Whether a name is in scope where it is written: defined for the
        whole project, or bound by python in the same file."""
        return (
            value in self.index.defines
            or value in self.index.defaults
            or value in self.index.assigned_names.get(filename, ())
        )

    def _value_problem(self, entry: dict[str, Any], value: str, filename: str) -> str | None:
        """How a written value fails the type its statement documented.

        Only a value that cannot be right is reported: a literal of the
        wrong kind, or a name nothing in the project ever binds."""
        store = entry_store(self.index, entry)
        if store:
            if (
                "." in value
                and _DOTTED_NAME_RE.fullmatch(value)
                and value.rsplit(".", 1)[0] == store
                and value not in self.index.defines
                and value not in self.index.defaults
            ):
                return f"is not defined in {store}"
            return None

        kind = str(entry.get("type") or "").strip()
        if kind in ("float", "int"):
            if _NUMBER_RE.fullmatch(value):
                return None
            if _DOTTED_NAME_RE.fullmatch(value) and self._resolves(value, filename):
                return None
            return f"expects {kind}, got {value}"

        return None

    def _bad_arguments(self, node: Any, name: str, filename: str) -> list[str]:
        """Arguments that contradict what the statement documents.

        Only statements that document themselves are checked. Without that
        the full set of keywords is unknown, and a word that looks wrong
        could equally be one the statement accepts."""
        signature = statement_signature(name)
        if not signature:
            return []

        keywords = signature.get("keywords") or {}
        positional_count = len(signature.get("positional") or [])

        parsed = getattr(node, "parsed", None)
        if not isinstance(parsed, tuple) or not parsed or not isinstance(parsed[0], tuple):
            return []

        rest = argument_tokens(getattr(node, "line", "") or "", len(parsed[0]))

        reports = [
            (node.linenumber, message)
            for message in self._check_arguments(rest, name, keywords, positional_count, filename)
        ]
        reports.extend(self._bad_block_arguments(node, name, keywords, filename))
        return reports

    def _check_arguments(
            self,
            rest: list[str],
            name: str,
            keywords: dict[str, Any],
            positional_count: int,
            filename: str,
    ) -> list[str]:
        messages: list[str] = []
        awaiting = False
        filled = 0

        for index, token in enumerate(rest):
            if awaiting:
                awaiting = False
                continue

            entry = keywords.get(token)
            if isinstance(entry, dict):
                if str(entry.get("type") or "") == "flag":
                    continue
                if index + 1 >= len(rest):
                    messages.append(f"{name}: {token} is missing its value")
                    continue
                problem = self._value_problem(entry, rest[index + 1], filename)
                if problem:
                    messages.append(f"{name}: {token} {problem}")
                awaiting = True
                continue

            if filled < positional_count:
                filled += 1
                continue

            # Past the documented positional arguments a bare word can only
            # be a keyword. Values are left alone: only a word shaped like a
            # name is worth calling out, and it is most often a misspelling.
            if token.isidentifier():
                close = difflib.get_close_matches(token, list(keywords), n=1)
                hint = f"; did you mean {close[0]}?" if close else ""
                messages.append(f"{name}: unknown argument {token}{hint}")

        return messages

    def _bad_block_arguments(
            self,
            node: Any,
            name: str,
            keywords: dict[str, Any],
            filename: str,
    ) -> list[tuple[int, str]]:
        """Check a block that carries the statement's settings.

        A block can just as easily hold Ren'Py script — the ``random``
        statement's block is a list of say statements — and reading that as
        settings would call every line an unknown argument. Which kind it
        is was settled across the whole project, so a block whose only
        keyword is misspelled is still checked."""
        if not keywords or name not in self.index.settings_blocks:
            return []

        reports: list[tuple[int, str]] = []
        for entry in getattr(node, "block", None) or []:
            text = getattr(entry, "text", "") or ""
            if not text.strip():
                continue
            # Each line of a settings block is one keyword and its value.
            for message in self._check_arguments(text.split(), name, keywords, 0, filename):
                reports.append((getattr(entry, "number", node.linenumber), message))
        return reports

    def _unknown_statement_argument(self, node: Any) -> str | None:
        """Report an argument that names a member of a store the project
        defines, when that store has no such member.

        Only a plain dotted name inside a known namespace is judged: a bare
        local, a call or any other expression cannot be resolved from source
        and is left alone."""
        found = self._statement_name_and_first_argument(node)
        if found is None:
            return None
        name, argument = found

        if "." not in argument or not _DOTTED_NAME_RE.fullmatch(argument):
            return None
        if argument in self.index.defines or argument in self.index.defaults:
            return None

        namespace = argument.rsplit(".", 1)[0]

        positional = declared_positional(name)
        declared_store = entry_store(self.index, positional[0]) if positional else None
        if declared_store is not None and namespace != declared_store:
            # Reading an attribute off something else — commonly a variable
            # already holding a value of the right kind.
            return None

        if not self.index.namespace_members(namespace):
            # Not a store the project fills, so nothing can be concluded.
            return None

        return f"{name}: {argument} is not defined in {namespace}"

    def _collect_user_statement_assets(self, node: Any, filename: str) -> None:
        parsed = getattr(node, "parsed", None)
        if not isinstance(parsed, tuple) or len(parsed) != 2:
            return
        name, args = parsed
        if not isinstance(name, tuple) or not name:
            return
        if not isinstance(args, dict):
            return

        expression = args.get("file") or args.get("filename")
        if not isinstance(expression, str):
            return

        literal = _string_literal(expression)
        if literal is not None:
            self.index.asset_refs.append((literal, filename, node.linenumber, "file"))
        elif name[0] in ("play", "queue", "voice") and re.fullmatch(r"[A-Za-z_]\w*", expression):
            # Only these statements give a bare name the meaning "look it up
            # in the audio/ namespace"; anywhere else it is a plain variable
            # whose value is not known until runtime.
            self.index.asset_refs.append((expression, filename, node.linenumber, "audio"))

    def _collect_show_assets(self, node: Any, filename: str) -> None:
        imspec = getattr(node, "imspec", None)
        if imspec and isinstance(imspec, tuple) and len(imspec) > 0:
            name = imspec[0]
            if isinstance(name, tuple):
                name = " ".join(name)
            if name:
                self.index.asset_refs.append((name, filename, node.linenumber, "image"))
