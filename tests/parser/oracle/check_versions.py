"""Check which examples of `versions.json` an engine accepts: check_versions.py <sdk>"""

from __future__ import annotations

import json
import os
import sys
import tempfile

from engine import boot, parse, run_early, script_files


def main() -> None:
    boot(os.path.abspath(sys.argv[1]))

    import renpy

    for path in script_files(renpy.config.commondir):
        run_early(parse(path)[0])

    current = tuple(renpy.version_tuple[:3])
    with open(os.path.join(os.path.dirname(__file__), "versions.json"), encoding="utf-8") as f:
        examples = json.load(f)

    failures = 0
    with tempfile.TemporaryDirectory() as directory:
        path = os.path.join(directory, "example.rpy")
        for example in examples:
            with open(path, "w", encoding="utf-8") as f:
                f.write(example["source"])
            settings = example.get("config", {})
            defaults = {name: getattr(renpy.config, name, None) for name in settings}
            vars(renpy.config).update(settings)
            errors = parse(path)[1]
            vars(renpy.config).update(defaults)
            since, until = (tuple(map(int, example.get(key, "99").split("."))) for key in ("since", "until"))
            if (since <= current < until) == bool(errors):
                failures += 1
                print(f"{example['name']}: {errors[0] if errors else 'accepted'}")

    print(f"{'.'.join(map(str, current))}: {len(examples)} examples, {failures} wrong")
    sys.exit(1 if failures else 0)


main()
