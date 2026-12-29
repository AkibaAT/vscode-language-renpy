# Oka'Py Extension upgrade manifest.
# Uses the VS Code CLI to install or upgrade the extension.

import os
import subprocess
import installer
import renpy
from installer import _, exists, processing, info, run, error, download, _path

EXTENSION_URL = "https://github.com/AkibaAT/vscode-language-renpy/releases/latest/download/language-renpy-okapy.vsix"
EXTENSION_SHA256 = ""
VSIX_FILE = "temp:language-renpy-okapy.vsix"
UPSTREAM_EXTENSION_ID = "renpy.language-renpy"


# Note: Ren'Py's installer executes manifests via exec(src, {}, {}), so top-level
# bindings live in locals and are invisible to functions' __globals__.


def verify_sha256(filepath, expected, vsix_file):
    """Verifies a downloaded file against an expected SHA-256 hex digest."""
    import hashlib
    from installer import _, remove, error

    if not expected:
        return
    digest = hashlib.sha256()
    with open(filepath, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            digest.update(chunk)
    actual = digest.hexdigest().lower()
    if actual != expected.lower():
        remove(vsix_file)
        error(_("Downloaded Oka'Py extension failed checksum verification."))


if renpy.linux:
    renpy_arch = getattr(renpy, "arch", "x86_64")
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(renpy_arch)
    if not arch:
        error(_("Visual Studio Code is not supported on Linux architecture: {}").format(renpy_arch))
        code_bin = None
        environ = {}
    else:
        code_bin = "vscode/VSCode-linux-{}/bin/code".format(arch)
        environ = {"VSCODE_DEV": "", "VSCODE_IPC_HOOK_CLI": "", "DONT_PROMPT_WSL_INSTALL": "1"}
elif renpy.windows:
    code_bin = "vscode\\VSCode-win32-x64\\bin\\code.cmd"
    environ = {"VSCODE_DEV": ""}
elif renpy.macintosh:
    code_bin = "vscode/Visual Studio Code.app/Contents/Resources/app/bin/code"
    environ = {"VSCODE_DEV": "", "VSCODE_IPC_HOOK_CLI": ""}
else:
    error(_("Visual Studio Code is not supported on your platform."))
    code_bin = None
    environ = {}

if code_bin:
    if not exists(code_bin):
        error(_("Visual Studio Code is not installed. Please install Visual Studio Code first."))

    processing(_("Downloading Oka'Py extension..."))
    download(EXTENSION_URL, VSIX_FILE)
    vsix_path = _path(VSIX_FILE)
    verify_sha256(vsix_path, EXTENSION_SHA256, VSIX_FILE)

    processing(_("Installing Oka'Py extension..."))
    # Avoid installer.run() here because a non-zero exit (when the upstream extension is not installed)
    # invokes interface.error() and aborts the manifest before upgrade.
    try:
        subprocess.run(
            [_path(code_bin), "--uninstall-extension", UPSTREAM_EXTENSION_ID],
            cwd=installer.target,
            env=dict(os.environ) | environ,
            check=False,
        )
    except OSError:
        pass
    run(code_bin, "--install-extension", vsix_path, "--force", environ=environ)

    info(_("Oka'Py extension has been upgraded successfully."))
