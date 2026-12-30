# Changelog

## 1.0.1

* Image hover previews for `show` and character `say` statements now replay
  prior scene state (`show`, `scene`, `hide`, sticky vs. `@` temporary
  attributes, layers, `as` tags, and branches), resolving `layeredimage` groups
  and defaults as well as static auto-defined images like Ren'Py.
* Added a built-in GitHub Releases self-updater (`renpy.updates.mode` and
  **Renpy: Check for Updates**) with SHA-256 verification and silent VSIX
  installation.

## 1.0.0

* Switched to independent SemVer versioning, decoupled from Ren'Py releases.
  Entries for 806.2.0 and older are from the upstream Ren'Py extension.
* Rewrote the language server in TypeScript so it runs without a Ren'Py SDK or
  Python. References and rename now cover Python blocks, dialogue interpolation,
  and screen actions.
* Custom statements registered by a game are completed from their parse
  function docstrings; `lint` callbacks are no longer executed.
* Added compatibility checks for Ren'Py 7.5/8.0 through 8.6 (plus the 8.7
  `inherit` statement). Syntax and
  properties requiring a newer release are flagged as errors and omitted from
  completion, and removed syntax is flagged as well. The target version is
  detected from the local engine or `renpy.renpyExecutableLocation` and can be
  overridden with `renpy.targetVersion`.
* Compatibility checks honor `config` flags that restore older behavior:
  `allow_duplicate_labels`, `atl_pos_only`, `check_conflicting_properties`,
  `check_translate_none`, `ignore_duplicate_labels`, `interpolate_exprs`,
  `keyword_after_python`, `munge_in_strings`, and `tlid_only_considers_say`.
  Flags set too late for Ren'Py to read are ignored.
* Added hybrid Python syntax checking: delegates to a persistent isolated
  worker running the configured Ren'Py SDK's Python interpreter (`ast.parse`
  + `compile` with Ren'Py's Python 2 compatibility rewrites) when trusted, and
  falls back to lightweight token/bracket/indentation checks when no SDK is
  configured or in Restricted Mode. Ren'Py 7 projects are skipped.
* Class-aware resolution for attributes and methods via `self.x`, `super().x`,
  inherited members, and typed variables (`Class().x` is supported everywhere
  except completion). Same-named classes in different stores stay separate.
* Discovers images and audio in `config.image_directories` and
  `config.audio_directories`.
* Computes translation coverage IDs per Ren'Py release (counting `voice` lines
  up through Ren'Py 8.5.0).
* Added DAP debugging support with breakpoints, watch expressions, debug
  console, Scene Inspector (including live layered image attribute toggling and
  previews), and Rollback History. Requires an SDK with the debug server (such
  as Oka'Py); otherwise F5 runs the game directly.
* Added Follow Cursor and Follow Game modes in the status bar to keep the
  running game and editor cursor in sync. Follow Cursor applies overrides from
  `renpy.debug.previewVariables`, and Follow Game highlights the active line
  without stealing focus.
* Added Asset Audit (`Renpy: Audit Assets`) Markdown reports with ignore rules
  and clickable file links, and Translation Coverage
  (`Renpy: Check Translation Coverage`) with `translate` stub generation.
* Added inline hover previews for direct image files and live Oka'Py renders
  (including layered images), plus file links for audio and video.
* Added the Dialogue Graph panel showing label and choice flow, missing jump or
  call targets, engine hooks, labels entered from screens, live label
  highlighting while debugging, and Ctrl/Cmd-click to open nodes in new tabs.
* Project-wide checks for filenames, variable names, `persistent`, `store`, and
  obsolete functions now allow accented names, documented underscore names, and
  cross-file definitions, and accept indentation valid in Ren'Py.
* Editing long scripts no longer blocks the UI thread.
* Color previews now handle decimal `Color((r, g, b))` and `color=(r, g, b)`.
* Removed the "Refresh Ren'Py diagnostics" command because diagnostics update
  automatically.
* Added the Ren'Py Project Outline view.

## 806.2.0

* Security: in Restricted Mode (an untrusted workspace), the extension no longer
  runs Ren'Py: not when compiling on save, and not from the run, compile, or
  debug commands. `renpy.renpyExecutableLocation` is also now a restricted
  configuration, so a workspace's settings can't choose the program that runs.
  Thanks to Jorian Woltjer for reporting this.
* Tasks now quote the Ren'Py executable path, so they work when it contains
  spaces or other characters that are special to the shell.
* Ren'Py tasks work without `renpy.renpyExecutableLocation` set: running one
  explains that the setting is missing, instead of an error being logged every
  time VS Code lists tasks. Changing the setting takes effect without
  reloading.
* Ren'Py 8.6 support. The version is now 806.0.0.
* Test language: highlight the new `while`, `for`, `break`, and `continue`
  statements, the `text` selector (and its `expression` alias), `label`
  conditions, and `repeat`.
* F-strings follow PEP 701 (Python 3.12, used by Ren'Py 8.6): a format spec may
  contain any fill character, including a quote (`f"{x:'>10}"`), a replacement
  field may span lines and contain comments, and a bad format spec no longer
  breaks highlighting on the following lines.
* Python highlighting is updated through Python 3.15: `lazy import` and
  `lazy from`, template strings (`t"..."`), `type` aliases, type parameter
  lists on `def` and `class` (with bounds and defaults), `except*`, and
  decorators that are any expression.
* Text interpolation accepts the `!f` flag, as in `[name!f]`.
* ATL and transform properties: `gl_texture_scaling_tex0` to `tex3`, and any
  property starting with `u_`, `gl_texture_wrap_`, or `gl_texture_scaling_`.
* Updated the Ren'Py API data and keyword lists from Ren'Py 8.6.

## 805.1.0

* Stable release.
* New versioning scheme. 805 means it's for Ren'Py 8.5.

## 8.6.0

* Mistakenly published stable release.
* Arguments passed to the shell by tasks are now quoted by VS Code, allowing the
  commands to work even if spaces are in the directory names.

## 8.5.0

* Prerelease.
* Update to match Ren'Py 8.5. This includes screen properties, ATL properties, and
  the API.
* Syntax highlighting for the test sub-language.
* Ren'Py injection for _ren.py and markdown files.
* Use Child process for debugging instead of a terminal.

## 2.4.x

* The first stable release targeting Ren'Py 8.3.

## 2.3.x

* Development of Ren'Py language has moved to the Ren'Py project.
* Updated the Ren'Py API to match the in-development version of Ren'Py 8.3.
