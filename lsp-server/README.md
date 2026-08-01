# Ren'Py Language Server Protocol (LSP)

A full-featured LSP server for Ren'Py script files (`.rpy`, `.rpym`), powered by Ren'Py's own parser and lexer.

## Quick Start

1. Set in your workspace `.vscode/settings.json`:

```json
{
  "renpy.lsp.enabled": true,
  "renpy.lsp.pythonPath": "/path/to/renpy/.venv/bin/python",
  "renpy.lsp.renpyBase": "/path/to/renpy"
}
```

2. Reload VS Code. The status bar will show "Ren'Py LSP" when connected.

## Architecture

```
renpy/lsp/
├── __init__.py        # Entry point (python -m renpy.lsp)
├── __main__.py        # CLI entry point
├── bootstrap.py       # Minimal Ren'Py parser bootstrap (no display/audio)
├── project.py         # AST-based project scanner, symbol index, disk cache
├── tokenizer.py       # Semantic tokenizer (Cython-accelerated)
├── _fallback.py       # Pure Python lexersupport fallback
├── server.py          # pygls v2 LSP server (all features)
└── profile.py         # Performance profiling script
```

### bootstrap.py

Two modes, tried in order:

1. **Full engine graph** — runs the engine's own `import_all()` (display, text, audio, sl2, exports, defaultstore) headlessly with dummy SDL drivers, exactly as engine startup wires it. Screens, layeredimages, and custom SL statements/displayables parse natively, and `python early` blocks see the real store and exports API. This is the mode in any SDK with compiled modules.
2. **Minimal stub mode** — imports just the parser chain and stubs the engine pieces it touches (exports, minstore, style). Screens/layeredimages surface as recorded limitations with a regex fallback. This is the fallback for source-only checkouts (CI).

Script files are scanned in lexicographic order across the whole tree, matching the engine's load order, so statements registered by one file parse in every file sorting after it.

### project.py

Scans all `.rpy`/`.rpym` files in the game directory using Ren'Py's real parser. Builds a symbol index with:
- Labels, screens, transforms, images, defines, defaults, characters, styles
- Per-file AST storage for references/rename/code lenses
- Disk cache (`.json`) keyed by file mtimes for instant warm startup
- Asset references (show/scene image names, play/queue files and `audio.` names, image statement files, and quoted asset paths anywhere in game sources — screens, gui defines, python), audited against the same `images/` and `audio/` name mapping the engine applies at launch. The unused check covers images, audio, fonts, and movies; files resolving through `renpy/common` (e.g. the DejaVu fonts) are never reported missing

`python early` blocks are executed during the scan, exactly as the engine executes them at launch: this registers creator-defined statements (`play`, `pause`, custom CDS in the game) so files using them parse correctly. A block that needs engine subsystems the scanner doesn't provide is skipped, and the statements it would define stay unknown.

### tokenizer.py

Produces semantic tokens for syntax highlighting. Uses Ren'Py's Cython `lexersupport` module for fast word/string/operator matching. Handles:
- All Ren'Py statement types (label, show, scene, menu, define, etc.)
- ATL blocks (warper functions, properties, interpolation)
- Screen language (displayables, properties, `use`, `for`, `if`)
- Style blocks (properties, `take`, `variant`)
- Layeredimage blocks (`group`, `attribute`, `always`)
- Monologue mode (multi-line dialogue)
- Triple-quoted strings spanning lines
- Text tags (`{b}`, `{color=#fff}`) and interpolations (`[var]`)
- `$` python lines with full python tokenization
- Error recovery with context reset

### server.py

pygls v2 LSP server implementing 50+ features:

| Category | Features |
|---|---|
| Semantic tokens | Full, range, delta (incremental) |
| Completions | Labels, images, screens, transforms, characters, ATL properties/warper, screen displayables (snippets), screen/style properties |
| Navigation | Definition, type definition, references, workspace symbols, call hierarchy |
| Editing | Rename (workspace-wide), linked editing, formatting, on-type formatting |
| Code actions | Create missing label, extract screen, extract transform |
| Information | Hover (character names), document symbols, document links, inlay hints, code lenses |
| Diagnostics | Parse errors, undefined labels, workspace-wide on startup |

## Commands

| Command | Keybinding | Description |
|---|---|---|
| `renpy.goToLabel` | `Ctrl+Shift+L` | Quick pick label navigation |
| `renpy.goToScreen` | `Ctrl+Shift+S` | Quick pick screen navigation |
| `renpy.goToTransform` | — | Quick pick transform navigation |
| `renpy.goToImage` | — | Quick pick image navigation |
| `renpy.goToCharacter` | — | Quick pick character navigation |
| `renpy.createNewScreen` | `Ctrl+Alt+S` | Insert screen template |
| `renpy.createNewCharacter` | `Ctrl+Alt+C` | Insert character definition |
| `renpy.createNewLabel` | `Ctrl+Alt+L` | Insert label template |
| `renpy.validateAndRun` | `Ctrl+Shift+R` | Validate project then run |
| `renpy.checkLspConfig` | — | Validate LSP configuration |
| `renpy.restartLsp` | — | Restart the language server |

## Performance

Benchmarked on 1000 synthetic `.rpy` files:

| Operation | Time |
|---|---|
| Cold scan (1000 files) | 0.35s |
| Warm scan (cache hit) | 0.003s |
| Tokenize (500 lines) | 1.2ms |
| Delta computation | 0.005ms |

## Extending

### Adding a new completion context

1. Add detection logic in `_get_completion_context()` in `server.py`
2. Add a completion list function (e.g., `_my_completions()`)
3. Add an `elif context == "my_context":` branch in `on_completion()`

### Adding a new token type

1. Add to `TokenType` enum in `tokenizer.py`
2. Add to `TOKEN_TYPE_NAMES` list
3. Emit the token in the appropriate `_scan_*` function

### Adding a new code action

1. Add detection logic in `on_code_action()` in `server.py`
2. Build a `lsp.WorkspaceEdit` with the desired changes
3. Append a `lsp.CodeAction` to the actions list

## Testing

```bash
python -m unittest unittests.test_lsp -v
```

53 tests covering: tokenizer (all statement types, monologue, layeredimage, ATL clauses, multi-line strings, `$` python, translate), project scanner, and delta token computation.

## Profiling

```bash
python -m renpy.lsp.profile --files 1000 --lines 500
```
