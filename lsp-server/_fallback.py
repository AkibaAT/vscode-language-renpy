"""
Pure Python fallback for renpy.lexersupport Cython module.

Used when the compiled .so is unavailable (e.g. running the LSP on a
machine without the Ren'Py build artifacts).
"""

from __future__ import annotations

import re

_OPERATOR_RE = re.compile(
    r"(\.\.\.|//=|>>=|<<=|\*\*=|<>|<<|<=|>>|!=|==|\|\||&&|"
    r"[-+*/%@&|^~<>=!,;:.\[\]{}()$?]|:=)"
)

_WORD_RE = re.compile(r"[a-zA-Z_\u00a0-\ufffd][0-9a-zA-Z_\u00a0-\ufffd]*")


def match_whitespace(data: str, pos: int) -> int | None:
    length = len(data)
    i = pos
    while i < length and data[i] == " ":
        i += 1
    return None if i == pos else i


def match_logical_word(data: str, pos: int) -> int | None:
    length = len(data)
    i = pos
    while i < length:
        c = data[i]
        if not ("a" <= c <= "z" or "A" <= c <= "Z" or "0" <= c <= "9" or c == "_" or ord(c) >= 128):
            break
        i += 1
    return None if i == pos else i


def match_operator(data: str, pos: int) -> int | None:
    length = len(data)
    if pos >= length:
        return None

    c1 = data[pos]
    c2 = data[pos + 1] if pos + 1 < length else ""
    c3 = data[pos + 2] if pos + 2 < length else ""

    if c3 == "." and c2 == "." and c1 == ".":
        return pos + 3
    if c3 == "=" and c1 in "/><*" and c2 in "/><*":
        return pos + 3

    if c1 == "/" and c2 == "/":
        return pos + 2
    if c1 == ">" and c2 == ">":
        return pos + 2
    if c1 == "<" and c2 == "<":
        return pos + 2
    if c1 == "<" and c2 == ">":
        return pos + 2
    if c1 == "*" and c2 == "*":
        return pos + 2
    if c1 == "-" and c2 == ">":
        return pos + 2
    if c2 == "=" and c1 in "+-*/%@&|^:<>=!":
        return pos + 2

    if c1 in "+-*/%@&|^,:!.;=~<>$?[]{}()":
        return pos + 1

    return None


def match_string(data: str, prefix_pos: int, pos: int) -> tuple[int, bool, int, int | None] | int | None:
    length = len(data)
    if pos >= length:
        return None

    c = data[pos]
    if c not in "\"'`":
        return None

    prefix_len = pos - prefix_pos
    f_string = False
    if prefix_len == 1:
        c1 = data[prefix_pos]
        if c1 in "fF":
            f_string = True
        elif c1 not in "rRuUbB":
            return None
    elif prefix_len == 2:
        prefix_lower = data[prefix_pos:pos].lower()
        if prefix_lower in ("rf", "fr"):
            f_string = True
        elif prefix_lower not in ("rb", "br"):
            return None
    elif prefix_len != 0:
        return None

    pos += 1
    quote = c
    quote_size = 1

    if pos < length and data[pos] == quote:
        pos += 1
        if pos < length and data[pos] == quote:
            quote_size = 3
            pos += 1
        else:
            return pos, False, 0, None

    newlines = 0
    brace_depth = 0
    line_startpos = -1
    end_quote_size = 0
    need_munge = False
    last_c = ""

    while end_quote_size != quote_size:
        if pos >= length:
            return -1

        last_c = c
        c = data[pos]
        pos += 1

        if c == "\\":
            if pos < length and data[pos] == "\n":
                line_startpos = pos
                newlines += 1
            end_quote_size = 0
            pos += 1
            continue

        if f_string and c == "{" and pos < length and data[pos] != "{":
            end_quote_size = 0
            brace_depth = 1
            while brace_depth:
                if pos >= length:
                    return -1
                last_c = c
                c = data[pos]
                if c == "#":
                    nl = data.find("\n", pos)
                    if nl == -1:
                        return -1
                    pos = nl
                    c = "\n"
                pos += 1
                if c == "{":
                    brace_depth += 1
                elif c == "}":
                    brace_depth -= 1
                elif c == "\n":
                    line_startpos = pos
                    newlines += 1
            continue

        if c == "\n":
            end_quote_size = 0
            line_startpos = pos
            newlines += 1
        elif c == quote:
            end_quote_size += 1
        else:
            end_quote_size = 0

        if last_c == "_" and c == "_":
            need_munge = True

    return pos, need_munge, newlines, line_startpos if newlines else None
