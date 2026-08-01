#!/usr/bin/env bash

set -euo pipefail

PYGLS_VERSION="2.0.0"
LSPROTOCOL_VERSION="2025.0.0"
LSP_VERSION="0.1.0"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXTENSION_DIR="$(dirname "$SCRIPT_DIR")"
SOURCE_DIR="$EXTENSION_DIR/lsp-server"
SERVER_DIR="$EXTENSION_DIR/dist/server"

if [ ! -f "$SOURCE_DIR/__init__.py" ] || [ ! -f "$SOURCE_DIR/server.py" ]; then
    echo "Error: LSP server sources are missing from $SOURCE_DIR" >&2
    exit 1
fi

rm -rf "$SERVER_DIR"
mkdir -p "$SERVER_DIR/lsp" "$SERVER_DIR/deps"
cp "$SOURCE_DIR"/*.py "$SERVER_DIR/lsp/"
cp "$SOURCE_DIR/README.md" "$SERVER_DIR/lsp/"

python3 -m pip install \
    --disable-pip-version-check \
    --no-compile \
    --target "$SERVER_DIR/deps" \
    "pygls==$PYGLS_VERSION" \
    "lsprotocol==$LSPROTOCOL_VERSION"

cat > "$SERVER_DIR/__main__.py" <<'PYTHON'
"""Launch the Ren'Py language server against an installed SDK."""

from __future__ import annotations

import os
import sys


server_dir = os.path.dirname(os.path.abspath(__file__))
deps_dir = os.path.join(server_dir, "deps")
sys.path.insert(0, deps_dir)

if len(sys.argv) < 2:
    raise SystemExit("Usage: __main__.py <renpy-sdk-path>")

sdk_path = os.path.abspath(sys.argv[1])
sys.argv = [sys.argv[0], *sys.argv[2:]]
sys.path.insert(0, sdk_path)

# The server resolves the engine base from this; workspace-derived
# guesses would pick up a game's shipped runtime instead of the SDK.
os.environ.setdefault("RENPY_LSP_RENPY_BASE", sdk_path)

import renpy

renpy.__path__.append(server_dir)

from renpy.lsp.server import run_server

run_server()
PYTHON

build_date="$(date -u +%Y-%m-%d)"
cat > "$SERVER_DIR/SERVER_INFO.json" <<JSON
{
  "lspVersion": "$LSP_VERSION",
  "pygls": "$PYGLS_VERSION",
  "lsprotocol": "$LSPROTOCOL_VERSION",
  "date": "$build_date"
}
JSON

echo "Built Ren'Py language server $LSP_VERSION in $SERVER_DIR"
