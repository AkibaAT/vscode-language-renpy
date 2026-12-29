export const enum Char {
    Tab = 9,
    Newline = 10,
    Return = 13,
    Space = 32,
    DoubleQuote = 34,
    Hash = 35,
    Quote = 39,
    OpenParen = 40,
    CloseParen = 41,
    Plus = 43,
    Comma = 44,
    Minus = 45,
    Dot = 46,
    Zero = 48,
    Nine = 57,
    Colon = 58,
    OpenBracket = 91,
    Backslash = 92,
    CloseBracket = 93,
    Backtick = 96,
    OpenBrace = 123,
    CloseBrace = 125,
}

export function isDigit(code: number): boolean {
    return code >= Char.Zero && code <= Char.Nine;
}

export function isWordStart(code: number): boolean {
    if (code < 128) return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95;
    return code >= 0xa0 && code <= 0xfffd && (code < 0xd800 || code > 0xdfff);
}

export function isWordPart(code: number): boolean {
    return isWordStart(code) || isDigit(code);
}

/** Whitespace as Python's `str.isspace` defines it. */
export function isSpace(code: number): boolean {
    if (code < 128) return code === Char.Space || (code >= Char.Tab && code <= Char.Return) || (code >= 28 && code <= 31);
    return code === 0x85 || code === 0xa0 || (code >= 0x1680 && code !== 0xfeff && /\s/.test(String.fromCharCode(code)));
}

export function isQuote(code: number): boolean {
    return code === Char.DoubleQuote || code === Char.Quote || code === Char.Backtick;
}

/** Length of an escaped newline at `pos`, or 0. */
export function escapedNewline(source: string, pos: number): number {
    if (source.charCodeAt(pos) !== Char.Backslash) return 0;
    const next = source.charCodeAt(pos + 1);
    if (next === Char.Newline) return 2;
    return next === Char.Return && source.charCodeAt(pos + 2) === Char.Newline ? 3 : 0;
}

/** Detaches a slice from its backing parent string (V8 creates sliced strings at length >= 13). */
export function detach(text: string): string {
    return text.length < 13 ? text : ` ${text}`.slice(1);
}
