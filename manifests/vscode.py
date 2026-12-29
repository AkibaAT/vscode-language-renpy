# Oka'Py Editor installer manifest.
# Downloads VS Code from Microsoft and installs the Oka'Py extension.

import renpy
from installer import _, remove, exists, move, mkdir, unpack, error, info

EXTENSION_URL = "https://github.com/AkibaAT/vscode-language-renpy/releases/latest/download/language-renpy-okapy.vsix"
EXTENSION_SHA256 = ""
VSIX_FILE = "temp:language-renpy-okapy.vsix"
UPSTREAM_EXTENSION_ID = "renpy.language-renpy"


# Note: Ren'Py's installer executes manifests via exec(src, {}, {}), so top-level
# bindings live in locals and are invisible to functions' __globals__. Every
# helper below imports its own dependencies and takes config values as arguments.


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


def download(url, filename):
    """Downloads a VS Code archive with download-page headers."""
    import installer
    import renpy
    import requests
    import time
    from renpy.store import interface

    installer.download_url = url
    installer.download_file = installer._friendly(filename)
    filename = installer._path(filename)
    progress_time = time.time()

    try:
        response = requests.get(
            url,
            stream=True,
            proxies=renpy.exports.proxies,
            timeout=60,
            headers={
                "Referer": "https://code.visualstudio.com/download",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 renpy/8",
            },
        )
        response.raise_for_status()
        total_size = max(1, int(response.headers.get("content-length") or 1))
        downloaded = 0

        with open(filename, "wb") as f:
            for chunk in response.iter_content(65536):
                f.write(chunk)
                downloaded += len(chunk)
                if time.time() - progress_time > 0.1:
                    progress_time = time.time()
                    if not installer.quiet:
                        interface.processing(
                            installer._("Downloading [installer.download_file]..."),
                            complete=downloaded,
                            total=total_size,
                        )
    except renpy.game.CONTROL_EXCEPTIONS:
        raise
    except Exception as e:
        installer.error(installer._("Could not download VS Code: {}").format(str(e).replace("[", "[[").replace("{", "{{")))


def install_extension(code_bin, environ, extension_url, extension_sha256, vsix_file, upstream_extension_id, verify_fn):
    """Downloads, verifies, and installs the Oka'Py extension, removing the conflicting upstream extension."""
    import os
    import subprocess
    import installer
    from installer import _, processing, run, download as installer_download, _path

    processing(_("Downloading Oka'Py extension..."))
    installer_download(extension_url, vsix_file)
    vsix_path = _path(vsix_file)
    verify_fn(vsix_path, extension_sha256, vsix_file)

    processing(_("Installing Oka'Py extension..."))
    # Avoid installer.run() here because a non-zero exit (when the upstream extension is not installed)
    # invokes interface.error() and aborts the manifest before installation.
    try:
        subprocess.run(
            [_path(code_bin), "--uninstall-extension", upstream_extension_id],
            cwd=installer.target,
            env=dict(os.environ) | environ,
            check=False,
        )
    except OSError:
        pass
    run(code_bin, "--install-extension", vsix_path, "--force", environ=environ)


info(_("Visual Studio Code is licensed under {a=https://code.visualstudio.com/license}Microsoft Software License Terms{/a}.\n\nBy installing, you agree to these terms."))

if renpy.linux:
    renpy_arch = getattr(renpy, "arch", "x86_64")
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(renpy_arch)
    if not arch:
        error(_("Visual Studio Code is not supported on Linux architecture: {}").format(renpy_arch))
    else:
        download("https://code.visualstudio.com/sha/download?build=stable&os=linux-{}".format(arch), "temp:vscode.tar.gz")

        remove("temp:vscode-data")
        if exists("vscode/VSCode-linux-{}/data".format(arch)):
            move("vscode/VSCode-linux-{}/data".format(arch), "temp:vscode-data")

        mkdir("vscode")
        remove("vscode/VSCode-linux-{}".format(arch))
        unpack("temp:vscode.tar.gz", "vscode")

        if exists("temp:vscode-data"):
            move("temp:vscode-data", "vscode/VSCode-linux-{}/data".format(arch))
        else:
            mkdir("vscode/VSCode-linux-{}/data".format(arch))

        install_extension(
            "vscode/VSCode-linux-{}/bin/code".format(arch),
            {"VSCODE_DEV": "", "VSCODE_IPC_HOOK_CLI": "", "DONT_PROMPT_WSL_INSTALL": "1"},
            EXTENSION_URL,
            EXTENSION_SHA256,
            VSIX_FILE,
            UPSTREAM_EXTENSION_ID,
            verify_sha256,
        )

elif renpy.windows:
    download("https://code.visualstudio.com/sha/download?build=stable&os=win32-x64-archive", "temp:vscode.zip")

    remove("temp:vscode-data")
    if exists("vscode/VSCode-win32-x64/data"):
        move("vscode/VSCode-win32-x64/data", "temp:vscode-data")

    remove("vscode/VSCode-win32-x64")
    mkdir("vscode/VSCode-win32-x64")
    unpack("temp:vscode.zip", "vscode/VSCode-win32-x64")

    if exists("temp:vscode-data"):
        move("temp:vscode-data", "vscode/VSCode-win32-x64/data")
    else:
        mkdir("vscode/VSCode-win32-x64/data")

    install_extension(
        "vscode\\VSCode-win32-x64\\bin\\code.cmd",
        {"VSCODE_DEV": ""},
        EXTENSION_URL,
        EXTENSION_SHA256,
        VSIX_FILE,
        UPSTREAM_EXTENSION_ID,
        verify_sha256,
    )

elif renpy.macintosh:
    download("https://code.visualstudio.com/sha/download?build=stable&os=darwin-universal", "temp:vscode.zip")

    mkdir("vscode")
    remove("vscode/Visual Studio Code.app")
    unpack("temp:vscode.zip", "vscode")
    mkdir("vscode/code-portable-data")

    install_extension(
        "vscode/Visual Studio Code.app/Contents/Resources/app/bin/code",
        {"VSCODE_DEV": "", "VSCODE_IPC_HOOK_CLI": ""},
        EXTENSION_URL,
        EXTENSION_SHA256,
        VSIX_FILE,
        UPSTREAM_EXTENSION_ID,
        verify_sha256,
    )

else:
    error(_("Visual Studio Code is not supported on your platform."))
