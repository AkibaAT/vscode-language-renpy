/** Python keywords shared across parsers and indexers. */
export const PYTHON_KEYWORDS = new Set(
    (
        "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda " +
        "nonlocal not or pass raise return try while with yield"
    ).split(" ")
);

/** Python 3 built-in names and exceptions. */
export const PYTHON_BUILTINS = new Set(
    [
        "ArithmeticError AssertionError AttributeError BaseException BaseExceptionGroup BlockingIOError BrokenPipeError BufferError BytesWarning",
        "ChildProcessError ConnectionAbortedError ConnectionError ConnectionRefusedError ConnectionResetError DeprecationWarning EOFError Ellipsis",
        "EncodingWarning EnvironmentError Exception ExceptionGroup False FileExistsError FileNotFoundError FloatingPointError FutureWarning",
        "GeneratorExit IOError ImportError ImportWarning IndentationError IndexError InterruptedError IsADirectoryError KeyError KeyboardInterrupt",
        "LookupError MemoryError ModuleNotFoundError NameError None NotADirectoryError NotImplemented NotImplementedError OSError OverflowError",
        "PendingDeprecationWarning PermissionError ProcessLookupError RecursionError ReferenceError ResourceWarning RuntimeError RuntimeWarning",
        "StopAsyncIteration StopIteration SyntaxError SyntaxWarning SystemError SystemExit TabError TimeoutError True TypeError UnboundLocalError",
        "UnicodeDecodeError UnicodeEncodeError UnicodeError UnicodeTranslateError UnicodeWarning UserWarning ValueError Warning ZeroDivisionError",
        "abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr dict dir divmod enumerate",
        "eval exec exit filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len list locals",
        "map max memoryview min next object oct open ord pow print property quit range repr reversed round set setattr slice sorted staticmethod str",
        "sum super tuple type vars zip",
    ].flatMap((line) => line.split(" "))
);

/** Python 2 built-in names present in Ren'Py 7. */
export const PYTHON_2_BUILTINS = new Set(
    "StandardError apply basestring buffer cmp coerce execfile file intern long raw_input reduce reload unichr unicode xrange".split(" ")
);

/** Built-in Ren'Py engine namespace objects in the main store. */
export const ENGINE_NAMESPACES = new Set([
    "renpy",
    "config",
    "gui",
    "build",
    "persistent",
    "preferences",
    "_preferences",
    "store",
    "style",
    "layout",
    "audio",
    "achievement",
    "updater",
]);
