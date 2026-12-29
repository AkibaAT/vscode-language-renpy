#!/usr/bin/env bash
# Usage: scripts/update_from_renpy.sh <path-to-renpy> [--history]
set -euo pipefail

RENPY_ARG=${1:?usage: scripts/update_from_renpy.sh <path-to-renpy> [--history]}
shift
UPDATE_HISTORY=false
for arg in "$@"; do
    case "$arg" in
        --history) UPDATE_HISTORY=true ;;
        *)
            echo "Error: Unknown argument: $arg" >&2
            exit 1
            ;;
    esac
done

RENPY=$(cd -- "$RENPY_ARG" && pwd -P)

# Change to the root of the project.
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

JSON="$RENPY/sphinx/renpy.json"
if [[ ! -e "$JSON" ]]; then
    echo "Error: $JSON does not exist." >&2
    echo "Ensure that sphinx has been built at least once, and run with $0 <path to renpy>." >&2
    exit 1
fi

cp "$JSON" "src/renpy.json"
cp "$RENPY/tutorial/game/keywords.py" "scripts/keywords.py"

if [[ -x "$RENPY/.venv/bin/python" ]] && compgen -G "$RENPY/_renpy*.so" >/dev/null; then
    PYTHON="$RENPY/.venv/bin/python"
else
    os=$(uname -s | tr '[:upper:]' '[:lower:]')
    if [[ "$os" == "darwin" ]]; then
        PYTHON=$(find "$RENPY/lib" -path "*py3-mac*" -name python -print -quit)
    else
        PYTHON=$(find "$RENPY/lib" -path "*py3-${os}-$(uname -m)*" -name python -print -quit)
    fi
fi

if [[ -z "${PYTHON:-}" || ! -x "$PYTHON" ]]; then
    echo "Error: Could not find a Ren'Py Python interpreter in $RENPY" >&2
    exit 1
fi

"$PYTHON" tests/parser/oracle/dump_tables.py "$RENPY" src/parser/engine-tables.json
FORMATTED=(src/parser/engine-tables.json)

if [[ "$UPDATE_HISTORY" == true ]]; then
    python3 tests/parser/oracle/dump_history.py "$RENPY" src/parser/engine-history.json
    FORMATTED+=(src/parser/engine-history.json)
fi

if command -v npx >/dev/null 2>&1; then
    npx prettier --write "${FORMATTED[@]}"
fi
