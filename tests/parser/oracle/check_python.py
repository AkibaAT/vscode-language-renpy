"""Check which examples of `python.json` an engine compiles: check_python.py <sdk>"""

from __future__ import annotations

import json
import os
import sys
import warnings

from engine import boot


def main() -> None:
    boot(os.path.abspath(sys.argv[1]))

    import renpy

    warnings.simplefilter("ignore")
    current = tuple(renpy.version_tuple[:3])
    with open(os.path.join(os.path.dirname(__file__), "python.json"), encoding="utf-8") as f:
        examples = json.load(f)

    failures = 0
    for example in examples:
        try:
            renpy.python.py_compile(example["source"], example["mode"], filename="example.rpy", lineno=1)
            error = None
        except SyntaxError as e:
            error = str(e)
        since = tuple(map(int, example.get("since", "99").split(".")))
        if (since <= current) == bool(error):
            failures += 1
            print(f"{example['source']!r}: {error or 'accepted'}")

    print(f"{'.'.join(map(str, current))}: {len(examples)} examples, {failures} wrong")
    sys.exit(1 if failures else 0)


main()
