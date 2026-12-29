# Ren'Py Language (Oka'Py) for Visual Studio Code

A fork of the [Ren'Py extension](https://github.com/renpy/vscode-language-renpy) with a TypeScript language server that reads the whole project, Python code included. It supports Ren'Py 7.5 through 8.6 (plus the 8.7 `inherit` statement), with Python syntax checking enabled for Ren'Py 8. With [Oka'Py](https://github.com/AkibaAT/renpy), a fork of Ren'Py, it can also debug games.

## Setup

1. Uninstall the original Ren'Py extension (`renpy.language-renpy`). Both add the same commands, so they can't run side by side.
2. Download the `.vsix` file from the [releases](https://github.com/AkibaAT/vscode-language-renpy/releases) and pick it in **Extensions: Install from VSIX...**
3. Set `renpy.renpyExecutableLocation` to the `renpy.sh` or `renpy.exe` of your SDK. It is needed to run or debug games, to detect the SDK's Ren'Py version when your project doesn't contain the engine, and to run full SDK Python syntax checking (without it, or in Restricted Mode, the extension uses lightweight built-in bracket/indentation checks).

The extension needs VS Code 1.103 or newer.

## Added in this fork

These features work with every Ren'Py SDK.

### Diagnostics & version checks

![Diagnostics in chapter2.rpy](docs/images/checks.png)

Missing labels, screens, images, undefined `store.*` / `persistent.*` variables, obsolete APIs, and Python syntax errors are flagged before the game runs, including inside dialogue interpolation such as `[persistent.best_memory]`.

Scripts are checked against the project's Ren'Py version, and syntax from newer releases is reported as an error. Set `renpy.targetVersion` to override the target release, or set `renpy.diagnostics.diagnosticMode` to `workspace` to analyze unopened files as well.

### Rename

![Renaming a variable across files](docs/images/rename.png)

F2 renames a label, variable, image, or other definition in all scripts at once, including Python code, dialogue, and screens. Find All References searches the same places.

### Dialogue Graph

![Dialogue graph](docs/images/graph.png)

**Renpy: Show Dialogue Graph** draws how labels and choices lead to each other. Unreachable labels and jumps to missing labels stand out, and clicking the summary cycles through them. Engine hooks and labels opened from screens carry badges, and while debugging with Oka'Py the running label is highlighted. Click a box to open its script, or hold Ctrl/Cmd to open it in a new tab.

### Smaller additions

- The Ren'Py Project Outline in the Explorer lists project definitions, with toolbar buttons for the Dialogue Graph, Asset Audit, and Translation Coverage.
- Code lenses show reference counts and launch the game from any label.
- Speaker names appear inline next to character variables.
- Quick fixes create missing labels or screens.
- Includes call hierarchy across jumps and calls.
- **Renpy: Validate & Run** (`Ctrl+Shift+Alt+R` / `Cmd+Shift+Alt+R`) checks the project for errors before launching the game.
- **Renpy: Audit Assets** opens a Markdown report listing missing and unused files with clickable links, file sizes, and `renpy.audit.*` ignore rules.
- **Renpy: Check Translation Coverage** opens a panel showing untranslated lines per language, jumps directly to them, and exports Ren'Py `translate` stubs.
- Hovering over `show`, `scene`, `image`, `layeredimage`, character say lines, or quoted media paths previews direct image files inline, uses live renders while debugging with Oka'Py (including layered images), and links to audio and video files.

## Added with Oka'Py

Oka'Py includes a debug server. The extension detects it and turns F5 into a debugger. With other SDKs, F5 runs the game and the views below stay hidden.

### Debugger

![Paused at a breakpoint](docs/images/debugger.png)

Set breakpoints on Ren'Py statements and Python lines, with optional conditions or log messages. Unhandled exceptions pause the game and display the error inline below the failing line. While paused, variable values appear inline, and you can inspect or modify state in the Debug Console. Step Back uses Ren'Py's rollback, reverting variables to their previous values.

**Renpy: Run to Line** and **Renpy: Jump to Label** jump the running game to another script location.

**Follow Cursor** and **Follow Game** in the status bar keep the game and editor cursor in sync. In Follow Cursor mode, `renpy.debug.previewVariables` applies variable overrides when warping. In Follow Game mode, the editor highlights the active line without stealing focus.

### Debug views

![Scene Inspector, Rollback History, and live layered image hover preview](docs/images/inspectors.png)

- **Scene Inspector** lists currently shown images, layered image attributes (with live toggling, preview, and `show` statement copying), screens, and playing audio.
- **Rollback History** lists statements available for rollback, tracks variable changes, and jumps to any checkpoint.

## From the original extension

Syntax highlighting, snippets, completion, hover, go to definition, signature help, color previews, and document symbols are preserved from upstream and backed by the new language server for project-aware queries.

## Contributing

[Contributing.md](Contributing.md) explains how to build the extension and run its tests.

## License & third-party notices

This extension is licensed under the MIT License (see [LICENSE](LICENSE)). Packaged releases also bundle third-party npm packages whose license texts are shipped in `dist/packages.LICENSE.txt` and `dist/webview/webview.LICENSE.txt`.

## Thanks to

- All contributors of [vscode-language-renpy](https://github.com/renpy/vscode-language-renpy) and [language-renpy](https://github.com/renpy/language-renpy), where the snippets come from
- [Koroshiya](https://github.com/koroshiya) for [Sublime-Renpy](https://github.com/koroshiya/Sublime-Renpy)
