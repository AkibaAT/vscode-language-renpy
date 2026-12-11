from __future__ import annotations

import importlib
import os
import sys
import time
from types import ModuleType, SimpleNamespace
from typing import Any


def bootstrap(renpy_base: str, gamedir: str) -> None:
    if renpy_base not in sys.path:
        sys.path.insert(0, renpy_base)

    os.environ.setdefault("SDL_AUDIODRIVER", "dummy")
    os.environ.setdefault("SDL_VIDEODRIVER", "dummy")

    import renpy

    global _bootstrapped, screen_language

    # Module imports and parser wiring happen once per process; the
    # engine graph doesn't tolerate a second import_all. Per-project
    # state (config paths, game dir) below is refreshed on every call.
    if not _bootstrapped:
        screen_language = _try_import_all()

        if screen_language:
            # Engine startup wires child statements (if, on, key,
            # default, ...) into the screen and displayable parsers here.
            import renpy.sl2.slparser

            renpy.sl2.slparser.init()
        else:
            _minimal_bootstrap(renpy)

        _bootstrapped = True

    # ``python early`` blocks use renpy.register_statement through the
    # store's renpy binding.
    renpy.register_statement = renpy.statements.register  # type: ignore[attr-defined]

    basedir = os.path.dirname(gamedir)

    renpy.config.basedir = basedir
    renpy.config.renpy_base = renpy_base
    renpy.config.gamedir = gamedir
    renpy.config.alternate_unelide_path = None
    renpy.config.munge_in_strings = False
    renpy.config.commondir = os.path.join(renpy_base, "renpy", "common")
    renpy.config.searchpath = [gamedir]

    renpy.game.args = _FakeArgs()  # type: ignore[assignment]

    # Revertable containers created by ``python early`` code register
    # themselves with the rollback log; a discard-everything log keeps
    # them working without retaining rollback state.
    renpy.game.log = SimpleNamespace(mutated=_DiscardingMutated())  # type: ignore[assignment]

    _register_warpers(renpy)
    _register_properties(renpy)


def _try_import_all() -> bool:
    """Run the engine's own import_all: the full module graph (display,
    text, sl2, exports, defaultstore) wired exactly as the engine wires
    it before loading a game, so screens parse natively and store code
    sees the real API. Needs the compiled modules and pygame_sdl2 the
    SDK ships; a source-only checkout falls back to the stub path."""
    import renpy

    try:
        # Modules importing plain pygame get renpy.pygame under that
        # name, the same aliasing the engine's bootstrap performs.
        import renpy.pygame

        renpy.pygame.import_as_pygame()

        renpy.import_all()
    except Exception:  # noqa: BLE001
        return False
    return True


def _minimal_bootstrap(renpy: Any) -> None:
    """Import just the parser chain and stub the engine pieces it
    touches. Screens and layeredimages don't parse in this mode; they
    surface as recorded limitations with a regex fallback."""
    for module_name in (
        "error",
        "config",
        "log",
        "object",
        "game",
        "preferences",
        "loader",
        "importer",
        "pyanalysis",
        "astsupport",
        "parameter",
        "ast",
        "atl",
        "curry",
        "color",
        "easy",
        "execution",
        "lexer",
        "parser",
        "statements",
    ):
        importlib.import_module(f"renpy.{module_name}")

    _ensure_script_module(renpy)
    _ensure_style_stub(renpy)
    _ensure_exports_stub(renpy)
    _ensure_minstore_stub(renpy)

    # The error function shadows the renpy.error module on the package,
    # as it does in the running engine.
    renpy.error = renpy.exports.error  # type: ignore[assignment]

    # Stub renpy.add_from to avoid pulling in renpy.arguments
    importlib.import_module("renpy.translation")
    add_from_mod = ModuleType("renpy.add_from")
    add_from_mod.report_missing = lambda *a, **kw: None  # type: ignore[attr-defined]
    sys.modules["renpy.add_from"] = add_from_mod
    renpy.add_from = add_from_mod  # type: ignore[attr-defined]

    # The translate-strings parser evals old/new strings against
    # renpy.store, which exists once the default store is created.
    import renpy.python

    renpy.python.create_store("store")
    renpy.store = sys.modules["store"]  # type: ignore[attr-defined]
    sys.modules["renpy.store"] = sys.modules["store"]

    # The audio modules import without the display stack. With them
    # present, game code that feature-detects renpy.audio.filter /
    # renpy.music before registering audio statements sees the real API,
    # so those statements register and parse.
    try:
        importlib.import_module("renpy.audio.audio")
        importlib.import_module("renpy.audio.music")
        importlib.import_module("renpy.audio.filter")
        renpy.exports.music = renpy.audio.music  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001, S110
        pass


# True once the sl2 chain is loaded and screen statements parse natively.
screen_language = False

# One-time module setup completed for this process.
_bootstrapped = False

def _statement_error(msg: str) -> None:
    """Raise a statement parse failure so the parser records it as a
    normal parse error."""
    raise Exception(msg)  # noqa: TRY002


def _ensure_exports_stub(renpy: Any) -> None:
    """The statement machinery reports failures through renpy.exports'
    error-handler stack; the real module needs the display stack, so a
    stub provides that stack plus the callables ``python early`` blocks
    commonly reach through the store's ``renpy`` binding (which the
    engine points at renpy.exports, not the package)."""
    if "renpy.exports" in sys.modules:
        return

    exports = ModuleType("renpy.exports")
    handlers: list[Any] = [_statement_error]

    def error(msg: str) -> None:
        handlers[-1](msg)

    exports._error_handlers = handlers  # type: ignore[attr-defined]
    exports.push_error_handler = handlers.append  # type: ignore[attr-defined]
    exports.pop_error_handler = lambda: handlers.pop()  # type: ignore[attr-defined]
    exports.error = error  # type: ignore[attr-defined]

    # Function re-exports whose names collide with renpy submodules, so
    # the package-fallback below would resolve them to the wrong object.
    exports.curry = renpy.curry.curry  # type: ignore[attr-defined]
    exports.partial = renpy.curry.partial  # type: ignore[attr-defined]
    exports.atl_warper = renpy.atl.atl_warper  # type: ignore[attr-defined]
    exports.register_statement = renpy.statements.register  # type: ignore[attr-defined]
    exports.pyanalysis = sys.modules["renpy.pyanalysis"]  # type: ignore[attr-defined]

    def _fallback(name: str) -> Any:
        return getattr(renpy, name)

    # Any other attribute resolves through the renpy package, which
    # covers submodules (renpy.ast, renpy.statements, ...) and the
    # bindings the bootstrap places on it.
    exports.__getattr__ = _fallback  # type: ignore[attr-defined]

    sys.modules["renpy.exports"] = exports
    renpy.exports = exports


class _DiscardingMutated:
    """Rollback bookkeeping sink: claims every object is already
    tracked and drops writes, so no rollback state accumulates."""

    def __contains__(self, _key: object) -> bool:
        return True

    def __setitem__(self, _key: object, _value: object) -> None:
        pass


class _FakeArgs:
    command = "compile"
    compile = True
    json_dump = None
    json_dump_private = False
    json_dump_common = False
    keep_orphan_rpyc = False
    lint = False
    warp = None
    savedir = None
    profile_display = False
    debug_image_cache = False


class MinimalScript:
    def __init__(self) -> None:
        self.all_pyexpr: list[Any] = []
        self.all_pycode: list[Any] = []
        self.all_stmts: list[Any] = []
        self.record_pycode = True
        self.translator = SimpleNamespace(default_translates={})
        self.namemap: dict[str, Any] = {}
        self.serial = 0

    def assign_names(self, stmts: Any, fn: str) -> None:
        all_stmts = _collapse_stmts(stmts)
        version = int(time.time() * 100) & 0xFFFFFFFF
        old_names = {stmt.name for stmt in all_stmts}

        for stmt in all_stmts:
            if stmt.name is None:
                while True:
                    name = (fn, version, self.serial)
                    self.serial += 1
                    if name not in old_names:
                        break
                stmt.name = name


def _collapse_stmts(stmts: Any) -> list[Any]:
    result: list[Any] = []
    for stmt in stmts:
        stmt.get_children(result.append)
    return result


def _ensure_script_module(renpy: Any) -> None:
    try:
        import renpy.script
    except (AttributeError, ImportError):
        sys.modules.pop("renpy.script", None)
        script_module = ModuleType("renpy.script")
        script_module.collapse_stmts = _collapse_stmts  # type: ignore[attr-defined]
        sys.modules["renpy.script"] = script_module
        renpy.script = script_module


def ensure_script() -> MinimalScript:
    import renpy.game

    if renpy.game.script is None:
        renpy.game.script = MinimalScript()  # type: ignore[assignment]
    return renpy.game.script  # type: ignore[return-value]


class _AllStyleProperties:
    def __contains__(self, _name: object) -> bool:
        return True


def _ensure_style_stub(renpy: Any) -> None:
    if hasattr(renpy, "style"):
        return
    try:
        # The compiled module carries Style and the property sets, and is
        # what the display stack (and so screen parsing) builds on.
        importlib.import_module("renpy.style")
    except Exception:  # noqa: BLE001
        renpy.style = SimpleNamespace(prefixed_all_properties=_AllStyleProperties())


def _ensure_minstore_stub(renpy: Any) -> None:
    """renpy.python.create_store seeds every store from renpy.minstore.
    The real module needs the display stack, so a stub carries the names
    ``python early`` blocks resolve through the store."""
    if "renpy.minstore" in sys.modules:
        return
    import renpy.revertable

    minstore = ModuleType("renpy.minstore")
    # The engine seeds stores with ``renpy`` bound to renpy.exports, so
    # store code like ``renpy.curry(...)`` calls functions, not modules.
    minstore.renpy = renpy.exports  # type: ignore[attr-defined]
    minstore._renpy_exports = renpy.exports  # type: ignore[attr-defined]
    minstore.config = renpy.config  # type: ignore[attr-defined]
    # py_compile rewrites container literals to these rollback-aware names.
    minstore.__renpy__list__ = renpy.revertable.RevertableList  # type: ignore[attr-defined]
    minstore.__renpy__dict__ = renpy.revertable.RevertableDict  # type: ignore[attr-defined]
    minstore.__renpy_defaultdict__ = renpy.revertable.RevertableDefaultDict  # type: ignore[attr-defined]
    minstore.__renpy__set__ = renpy.revertable.RevertableSet  # type: ignore[attr-defined]
    sys.modules["renpy.minstore"] = minstore
    renpy.minstore = minstore


_WARPER_NAMES = [
    "linear",
    "easeout", "easein", "ease",
    "easeout_quad", "easein_quad", "ease_quad",
    "easeout_cubic", "easein_cubic", "ease_cubic",
    "easeout_quart", "easein_quart", "ease_quart",
    "easeout_quint", "easein_quint", "ease_quint",
    "easeout_expo", "easein_expo", "ease_expo",
    "easeout_circ", "easein_circ", "ease_circ",
    "easeout_back", "easein_back", "ease_back",
    "easein_elastic", "easeout_elastic", "ease_elastic",
    "easein_bounce", "easeout_bounce", "ease_bounce",
]


def _register_warpers(renpy: Any) -> None:
    for name in _WARPER_NAMES:
        if name not in renpy.atl.warpers:
            renpy.atl.warpers[name] = lambda t: t


_PROPERTY_NAMES = [
    "additive", "alpha", "blend", "blur",
    "corner1", "corner2", "crop", "crop_relative",
    "debug", "delay", "events", "fit", "fps",
    "matrixanchor", "matrixcolor", "matrixtransform",
    "maxsize", "mesh", "mesh_pad", "nearest",
    "perspective", "rotate", "rotate_pad",
    "point_to", "orientation",
    "xrotate", "yrotate", "zrotate",
    "shader", "show_cancels_hide", "subpixel",
    "transform_anchor", "zoom",
    "xanchoraround", "xanchor", "xaround", "xoffset",
    "xpan", "xpos", "xsize", "xtile", "xzoom",
    "yanchoraround", "yanchor", "yaround", "yoffset",
    "ypan", "ypos", "ysize", "ytile", "yzoom",
    "zpos", "zzoom",
    "gl_anisotropic", "gl_blend_func", "gl_color_mask",
    "gl_cull_face", "gl_depth", "gl_drawable_resolution",
    "gl_mipmap", "gl_pixel_perfect", "gl_texture_scaling",
    "gl_texture_wrap", "gl_texture_wrap_tex0",
    "gl_texture_wrap_tex1", "gl_texture_wrap_tex2",
    "gl_texture_wrap_tex3",
    "alignaround", "align", "anchor", "anchorangle",
    "anchoraround", "anchorradius", "angle", "around",
    "offset", "pos", "radius", "size",
    "xalign", "xcenter", "xycenter", "xysize",
    "yalign", "ycenter", "_reset",
]


def _register_properties(renpy: Any) -> None:
    for name in _PROPERTY_NAMES:
        if name not in renpy.atl.PROPERTIES:
            renpy.atl.PROPERTIES[name] = object
