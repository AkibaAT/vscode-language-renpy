from __future__ import annotations

__all__ = ["main"]


def main() -> None:
    from .server import run_server

    run_server()
