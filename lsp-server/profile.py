"""Performance profiling for the Ren'Py LSP.

Generates synthetic .rpy files and benchmarks scan, tokenize, and delta operations.

Usage:
    python -m renpy.lsp.profile [--files 1000] [--lines 500]
"""

from __future__ import annotations

import argparse
import os
import random
import shutil
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from renpy.lsp.project import ProjectIndex
from renpy.lsp.server import _compute_token_delta, _tokens_to_lsp
from renpy.lsp.tokenizer import tokenize

_LABELS = ["start", "intro", "chapter1", "chapter2", "ending", "good_end", "bad_end", "secret"]
_CHARACTERS = ["e", "m", "s", "n", "a"]
_IMAGES = ["bg room", "bg park", "bg school", "eileen happy", "eileen sad", "mc neutral"]
_TRANSFORMS = ["left", "right", "center", "truecenter", "offscreenleft", "offscreenright"]
_SCREENS = ["main_menu", "game_menu", "preferences", "save", "load", "about", "help"]


def generate_file(idx: int, num_lines: int) -> str:
    lines: list[str] = []
    label = f"label_{idx}"
    lines.append(f"label {label}:")
    lines.append('    scene bg room with dissolve')
    lines.append('    show eileen happy at left')
    lines.append('    e "Hello there! This is line {b}bold{/b} text."')
    lines.append('    m "Response from character m with [name] interpolation."')
    lines.append(f'    $ x = {idx}')
    lines.append('    if x > 5:')
    lines.append('        jump chapter1')
    lines.append('    else:')
    lines.append('        jump chapter2')
    lines.append("")

    lines.append(f"transform transform_{idx}:")
    lines.append("    xpos 0.0")
    lines.append("    linear 1.0 xpos 1.0")
    lines.append("    ease 0.5 alpha 0.0")
    lines.append("    pause 0.5")
    lines.append("    linear 1.0 alpha 1.0")
    lines.append("")

    lines.append(f"screen screen_{idx}():")
    lines.append("    tag menu")
    lines.append("    vbox:")
    lines.append(f'        text "Screen {idx}"')
    lines.append('        textbutton "Click":')
    lines.append("            action Return()")
    lines.append("    for i in range(10):")
    lines.append('        text "[i]"')
    lines.append("")

    lines.append(f"define char_{idx} = Character(\"Char{idx}\", color=\"#c8ffc8\")")
    lines.append(f"default var_{idx} = 0")
    lines.append(f"image img_{idx} = \"img_{idx}.png\"")
    lines.append("")

    while len(lines) < num_lines:
        choice = random.randint(0, 5)
        if choice == 0:
            lines.append(f'    e "Dialogue line {len(lines)} with {{i}}italic{{/i}} text."')
        elif choice == 1:
            lines.append(f'    show eileen happy at {random.choice(_TRANSFORMS)}')
        elif choice == 2:
            lines.append(f'    $ var_{idx} += 1')
        elif choice == 3:
            lines.append(f'    if var_{idx} > {random.randint(1, 100)}:')
            lines.append(f'        jump {random.choice(_LABELS)}')
        elif choice == 4:
            lines.append(f'    play music "song_{random.randint(1, 20)}.ogg" fadeout 1.0')
        else:
            lines.append(f'    # Comment line {len(lines)}')

    return "\n".join(lines[:num_lines]) + "\n"


def profile_scan(gamedir: str, renpy_base: str, num_files: int) -> None:
    from renpy.lsp.project import Project

    print(f"\n=== Scan ({num_files} files) ===")

    t0 = time.perf_counter()
    project = Project(renpy_base, gamedir)
    index = project.scan_all()
    t1 = time.perf_counter()
    print(f"  Cold scan: {t1 - t0:.3f}s")
    print(f"  Labels: {len(index.labels)}, Screens: {len(index.screens)}, Transforms: {len(index.transforms)}")
    print(f"  Defines: {len(index.defines)}, Characters: {len(index.characters)}")
    print(f"  Total symbols: {len(index.all_names())}")

    t0 = time.perf_counter()
    project2 = Project(renpy_base, gamedir)
    project2.scan_all()
    t1 = time.perf_counter()
    print(f"  Warm scan (cache): {t1 - t0:.3f}s")


def profile_tokenize(num_lines: int) -> None:
    print(f"\n=== Tokenize ({num_lines} lines) ===")

    source = generate_file(0, num_lines)

    t0 = time.perf_counter()
    tokens = tokenize(source)
    t1 = time.perf_counter()
    print(f"  Cold tokenize: {(t1 - t0) * 1000:.1f}ms ({len(tokens)} tokens)")

    t0 = time.perf_counter()
    for _ in range(10):
        tokenize(source)
    t1 = time.perf_counter()
    print(f"  Avg tokenize (10 runs): {(t1 - t0) * 100:.1f}ms")


def profile_delta(num_lines: int) -> None:
    print(f"\n=== Delta ({num_lines} lines) ===")

    source = generate_file(0, num_lines)
    index = ProjectIndex()

    tokens = tokenize(source)
    data = _tokens_to_lsp(tokens, index, source)
    print(f"  Token data size: {len(data)} ints")

    # 10% change: modify a few lines
    lines = source.split("\n")
    modified = list(lines)
    for i in range(0, len(modified), 10):
        modified[i] = f'    e "Modified line {i}"'
    modified_source = "\n".join(modified)

    tokens2 = tokenize(modified_source)
    data2 = _tokens_to_lsp(tokens2, index, modified_source)

    t0 = time.perf_counter()
    for _ in range(100):
        _compute_token_delta(data, data2)
    t1 = time.perf_counter()
    print(f"  Delta (10% change, 100 runs): {(t1 - t0) * 10:.3f}ms avg")

    # 50% change
    modified2 = list(lines)
    for i in range(0, len(modified2), 2):
        modified2[i] = f'    m "Half changed line {i}"'
    modified_source2 = "\n".join(modified2)

    tokens3 = tokenize(modified_source2)
    data3 = _tokens_to_lsp(tokens3, index, modified_source2)

    t0 = time.perf_counter()
    for _ in range(100):
        result = _compute_token_delta(data, data3)
    t1 = time.perf_counter()
    fallback = result is None
    print(f"  Delta (50% change, 100 runs): {(t1 - t0) * 10:.3f}ms avg (fallback={fallback})")


def main() -> None:
    parser = argparse.ArgumentParser(description="Profile Ren'Py LSP performance")
    parser.add_argument("--files", type=int, default=1000, help="Number of synthetic .rpy files")
    parser.add_argument("--lines", type=int, default=500, help="Lines per file for tokenize benchmark")
    args = parser.parse_args()

    tmpdir = tempfile.mkdtemp(prefix="renpy_lsp_profile_")
    gamedir = os.path.join(tmpdir, "game")
    os.makedirs(gamedir)

    print(f"Generating {args.files} synthetic .rpy files in {gamedir}...")
    t0 = time.perf_counter()
    for i in range(args.files):
        content = generate_file(i, 50)
        with open(os.path.join(gamedir, f"script_{i:04d}.rpy"), "w") as f:
            f.write(content)
    t1 = time.perf_counter()
    print(f"  Generated in {t1 - t0:.2f}s")

    try:
        renpy_base = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        profile_scan(gamedir, renpy_base, args.files)
        profile_tokenize(args.lines)
        profile_delta(args.lines)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    print("\nDone.")


if __name__ == "__main__":
    main()
