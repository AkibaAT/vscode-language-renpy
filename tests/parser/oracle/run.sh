#!/usr/bin/env bash
# Usage: npm run test:oracle -- <sdk> [<game>/game ...]
set -euo pipefail

sdk=$(realpath "${1:?usage: run.sh <sdk> [game directory ...]}")
shift
games=("$sdk/renpy/common" "$sdk/the_question/game" "$sdk/gui/game" "$sdk/launcher/game" "$@")

if [[ -x "$sdk/.venv/bin/python" ]] && compgen -G "$sdk/_renpy*.so" >/dev/null; then
    python="$sdk/.venv/bin/python"
else
    os=$(uname -s | tr '[:upper:]' '[:lower:]')
    if [[ "$os" == "darwin" ]]; then
        python=$(find "$sdk/lib" -path "*py3-mac*" -name python -print -quit)
    else
        python=$(find "$sdk/lib" -path "*py3-${os}-$(uname -m)*" -name python -print -quit)
    fi
fi

if [[ -z "${python:-}" || ! -x "$python" ]]; then
    echo "Error: Could not find a Ren'Py Python interpreter in $sdk" >&2
    exit 1
fi

here=$(dirname "$(realpath "$0")")
cd "$here/../../.."

"$python" "$here/dump_ast.py" "$sdk" "${games[@]}" |
    TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register -r tsconfig-paths/register "$here/compare.ts" "$sdk"
