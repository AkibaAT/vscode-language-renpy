import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { PythonBatchChecker, PythonCheckIssue, PythonCheckItem } from "src/features/python-problems";
import { PythonRules } from "src/parser/python/python-errors";

const REQUEST_TIMEOUT_MS = 5000;
const MAX_RESTARTS = 3;

// Isolated pure-stdlib Python worker mirroring Ren'Py's py_compile + Py2 compatibility rewrites.
const WORKER_SCRIPT = String.raw`
import ast
import io
import json
import re
import sys
import token
import tokenize

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

OLD_OCTAL_RE = re.compile(r"^0(?:_?[0-7])+$")


def fix_octal(tokens):
    for t in tokens:
        if t.type == token.NUMBER and t.string != "0" and OLD_OCTAL_RE.fullmatch(t.string):
            yield tokenize.TokenInfo(token.NUMBER, "0o" + t.string[1:], t.start, t.end, t.line)
        else:
            yield t


def fix_spaceship(tokens):
    for t in tokens:
        if t.type == token.OP and t.string == "<>":
            yield tokenize.TokenInfo(token.OP, "!=", t.start, t.end, t.line)
        else:
            yield t


def fix_backtick(tokens):
    first = True
    for t in tokens:
        if t.type == token.OP and t.string == "\x60":
            if first:
                yield tokenize.TokenInfo(token.NAME, "repr", t.start, t.end, t.line)
                yield tokenize.TokenInfo(token.LPAR, "(", t.end, t.end, t.line)
                first = False
            else:
                yield tokenize.TokenInfo(token.RPAR, ")", t.start, t.end, t.line)
                first = True
        else:
            yield t


def fix_print_line(line):
    if len(line) < 2 or line[0].type != token.NAME or line[0].string != "print":
        return line
    if line[1].exact_type == token.LPAR:
        return line
    if line[1].exact_type == token.RIGHTSHIFT:
        newline = line[2:]
        if not newline or newline[0].type in (token.NEWLINE, token.NL, token.ENDMARKER):
            return line
    else:
        newline = line[1:]
    old = line[0]
    newline.insert(0, tokenize.TokenInfo(token.NUMBER, "0", old.start, old.start, old.line))
    newline.insert(1, tokenize.TokenInfo(token.OP, ",", old.end, old.end, old.line))
    return newline


def fix_raise_line(line):
    if len(line) < 4 or line[0].type != token.NAME or line[0].string != "raise":
        return line
    if line[1].exact_type != token.NAME or line[2].exact_type != token.COMMA:
        return line
    newline = list(line)
    newline[2] = tokenize.TokenInfo(token.LPAR, "(", line[2].start, line[2].end, line[2].line)
    newline.insert(-1, tokenize.TokenInfo(token.RPAR, ")", line[-2].end, line[-2].end, line[-2].line))
    return newline


def fix_lines(tokens, rewrites_raise):
    line = []
    extra = (token.NL, token.INDENT, token.DEDENT, token.COMMENT, token.ENDMARKER, token.ENCODING)
    for t in tokens:
        if not line and t.exact_type in extra:
            yield t
            continue
        line.append(t)
        if t.type != token.NEWLINE:
            continue
        line = fix_print_line(line)
        if rewrites_raise:
            line = fix_raise_line(line)
        yield from line
        line = []
    if line:
        line = fix_print_line(line)
        if rewrites_raise:
            line = fix_raise_line(line)
        yield from line


def fix_tokens(source, mode, rewrites_raise):
    bio = io.StringIO(source, None)
    toks = tokenize.generate_tokens(bio.readline)
    toks = fix_octal(toks)
    toks = fix_spaceship(toks)
    if rewrites_raise:
        toks = fix_backtick(toks)
    if mode != "eval":
        toks = fix_lines(toks, rewrites_raise)
    return tokenize.untokenize(toks)


class ReorderGlobals(ast.NodeTransformer):
    def __init__(self):
        self.globals = set()

    def visit_Global(self, node):
        for name in node.names:
            self.globals.add(name)
        return ast.copy_location(ast.Pass(), node)

    def visit_FunctionDef(self, node):
        old = self.globals
        self.globals = set()
        try:
            node = self.generic_visit(node)
            if self.globals:
                g = ast.copy_location(ast.Global(names=sorted(self.globals)), node)
                node.body.insert(0, g)
            return node
        finally:
            self.globals = old

    visit_AsyncFunctionDef = visit_FunctionDef


def wrap_hide(tree):
    hide = ast.parse("def _execute_python_hide(): pass\n_execute_python_hide()\n")
    for n in ast.walk(hide):
        ast.copy_location(n, hide.body[0])
    hide.body[0].body = tree.body
    tree.body = hide.body


def parse_and_compile(source, mode, minor, rewrites_raise):
    indented = mode != "eval" and (source.startswith(" ") or source.startswith("\t"))
    wrapped_eval = not indented and mode == "eval" and "\n" in source and bool(source.strip())
    lineno_delta = 0
    prepared = source
    if indented:
        prepared = "if True:\n" + source
        lineno_delta = 1
    elif wrapped_eval:
        prepared = "(\n" + source + "\n)"
        lineno_delta = 1

    py_mode = "exec" if mode == "hide" else mode
    fv = (3, min(minor, sys.version_info.minor))

    def parse_tree(text):
        return ast.parse(text, filename="<rpy>", mode=py_mode, feature_version=fv)

    try:
        tree = parse_tree(prepared)
    except SyntaxError as original:
        try:
            fixed = fix_tokens(prepared, mode, rewrites_raise)
            tree = parse_tree(fixed)
        except Exception:
            return original, lineno_delta

    if indented:
        tree.body = tree.body[0].body
    # Ren'Py wraps comprehensions and generators in synchronous lambdas, which forbid 'async for'.
    for node in ast.walk(tree):
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            if any(gen.is_async for gen in node.generators):
                err = SyntaxError("'async for' outside async function")
                err.lineno = getattr(node, "lineno", 1)
                err.offset = (getattr(node, "col_offset", 0) or 0) + 1
                err.end_lineno = getattr(node, "end_lineno", err.lineno)
                err.end_offset = (getattr(node, "end_col_offset", 0) or 0) + 1
                return err, lineno_delta
    if mode == "hide":
        wrap_hide(tree)

    try:
        compile(tree, "<rpy>", py_mode)
    except SyntaxError as original:
        try:
            tree = ReorderGlobals().visit(tree)
            ast.fix_missing_locations(tree)
            compile(tree, "<rpy>", py_mode)
        except Exception:
            return original, lineno_delta
    return None, lineno_delta


def utf16_len(s):
    return len(s.encode("utf-16-le")) // 2


def utf16_pos(lines, lineno, col_1based):
    if not lines:
        return 0
    idx = max(0, min(len(lines) - 1, lineno - 1))
    prefix = "".join(lines[:idx])
    line = lines[idx]
    col = max(0, min(len(line), (col_1based or 1) - 1))
    return utf16_len(prefix) + utf16_len(line[:col])


def check_one(source, mode, minor, rewrites_raise):
    err, delta = parse_and_compile(source, mode, minor, rewrites_raise)
    if err is None:
        return []
    needs_newer = False
    if minor < 12 and sys.version_info.minor >= 12:
        err12, _ = parse_and_compile(source, mode, 12, rewrites_raise)
        if err12 is None:
            needs_newer = True
    lines = source.splitlines(keepends=True)
    total = utf16_len(source)
    lineno = max(1, (err.lineno or 1) - delta)
    end_lineno = max(lineno, (getattr(err, "end_lineno", None) or err.lineno or 1) - delta)
    start = utf16_pos(lines, lineno, err.offset)
    end_offset = getattr(err, "end_offset", None)
    if end_offset and end_offset > 0:
        end = utf16_pos(lines, end_lineno, end_offset)
    else:
        end = min(total, start + 1)
    if end < start:
        end = start
    msg = err.msg or "invalid syntax"
    return [{"start": start, "end": end, "message": msg, "needsNewer": needs_newer}]


for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    req = json.loads(raw)
    minor = int(req.get("minor", 12))
    rewrites_raise = bool(req.get("rewritesRaise", True))
    results = [check_one(item["source"], item["mode"], minor, rewrites_raise) for item in req.get("items", ())]
    sys.stdout.write(json.dumps({"id": req["id"], "results": results}) + "\n")
    sys.stdout.flush()
`;

function sdkRoots(executable: string): string[] {
    let resolved = executable;
    try {
        resolved = fs.realpathSync(executable);
    } catch {
        // Fall back to the provided path when it cannot be canonicalized.
    }
    const dir = path.dirname(resolved);
    const roots = [dir];
    if (/[\\/][^\\/]+\.app[\\/]Contents[\\/]MacOS$/i.test(dir)) {
        roots.push(path.resolve(dir, "../../.."));
    }
    return roots;
}

function isExecutableFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

/** Finds the Python 3 interpreter bundled inside a Ren'Py SDK (or source checkout), or null. */
export function findSdkPython(executable: string): string | null {
    if (!executable) return null;
    const isWin = process.platform === "win32";
    const isMac = process.platform === "darwin";
    const binName = isWin ? "python.exe" : "python";
    const archMap: Record<string, string> = { x64: "x86_64", arm64: "aarch64", ia32: "i686" };
    const linuxArch = archMap[process.arch] ?? process.arch;

    for (const root of sdkRoots(executable)) {
        const candidates: string[] = [];
        // Source checkout virtualenv (only when Ren'Py source lives at root).
        if (isExecutableFile(path.join(root, "renpy", "__init__.py"))) {
            candidates.push(path.join(root, ".venv", isWin ? "Scripts" : "bin", binName));
        }
        if (isWin) {
            candidates.push(path.join(root, "lib", "py3-windows-x86_64", binName));
        } else if (isMac) {
            candidates.push(path.join(root, "lib", "py3-mac-universal", binName));
        } else {
            candidates.push(path.join(root, "lib", `py3-linux-${linuxArch}`, binName));
        }
        for (const candidate of candidates) {
            if (isExecutableFile(candidate)) return candidate;
        }

        // Fallback scan inside `lib/py3-<os>*` for other architectures/naming.
        const libDir = path.join(root, "lib");
        const prefix = isWin ? "py3-windows" : isMac ? "py3-mac" : "py3-linux";
        try {
            for (const entry of fs.readdirSync(libDir)) {
                if (!entry.startsWith(prefix)) continue;
                const candidate = path.join(libDir, entry, binName);
                if (isExecutableFile(candidate)) return candidate;
            }
        } catch {
            // No lib/ directory at this root.
        }
    }
    return null;
}

interface QueuedRequest {
    items: PythonCheckItem[];
    rules: PythonRules;
    resolve: (results: PythonCheckIssue[][] | null) => void;
}

interface ActiveRequest {
    id: number;
    resolve: (results: PythonCheckIssue[][] | null) => void;
    timer: NodeJS.Timeout;
}

/**
 * Persistent isolated Python 3 subprocess that checks embedded Python spans via
 * CPython's `ast.parse` + `compile`. Returns `null` when unavailable so callers
 * fall back cleanly to the lightweight TypeScript checker.
 */
export class PythonWorker implements PythonBatchChecker {
    private pythonPath: string | null = null;
    private child: cp.ChildProcessWithoutNullStreams | null = null;
    private buffer = "";
    private nextId = 1;
    private crashes = 0;
    private active: ActiveRequest | null = null;
    private readonly queue: QueuedRequest[] = [];

    get cacheKey(): string {
        return this.pythonPath && this.crashes < MAX_RESTARTS ? `sdk:${this.pythonPath}` : "fallback";
    }

    configure(pythonPath: string | null): void {
        if (pythonPath === this.pythonPath) return;
        this.stop();
        this.pythonPath = pythonPath;
        this.crashes = 0;
    }

    checkBatch(items: PythonCheckItem[], rules: PythonRules): Promise<PythonCheckIssue[][] | null> {
        if (!this.pythonPath || this.crashes >= MAX_RESTARTS) return Promise.resolve(null);
        if (items.length === 0) return Promise.resolve([]);
        return new Promise((resolve) => {
            this.queue.push({ items, rules, resolve });
            this.pump();
        });
    }

    dispose(): void {
        this.pythonPath = null;
        this.stop();
    }

    private pump(): void {
        if (this.active || this.queue.length === 0) return;

        while (this.queue.length > 0) {
            const next = this.queue.shift()!;
            if (!this.pythonPath || this.crashes >= MAX_RESTARTS) {
                next.resolve(null);
                continue;
            }
            const child = this.ensureProcess();
            if (!child) {
                next.resolve(null);
                continue;
            }

            const id = this.nextId++;
            const payload = JSON.stringify({ id, minor: next.rules.minor, rewritesRaise: next.rules.rewritesRaise, items: next.items }) + "\n";
            const timer = setTimeout(() => {
                if (this.active?.id !== id) return;
                const timedOut = this.active;
                this.active = null;
                this.crashes++;
                this.killProcess();
                timedOut.resolve(null);
                this.pump();
            }, REQUEST_TIMEOUT_MS);

            this.active = { id, resolve: next.resolve, timer };
            try {
                child.stdin.write(payload);
                return;
            } catch {
                clearTimeout(timer);
                this.active = null;
                this.crashes++;
                this.killProcess();
                next.resolve(null);
            }
        }
    }

    private ensureProcess(): cp.ChildProcessWithoutNullStreams | null {
        if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;
        if (!this.pythonPath) return null;

        try {
            const child = cp.spawn(this.pythonPath, ["-I", "-X", "utf8", "-u", "-c", WORKER_SCRIPT], {
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
            });
            this.child = child;
            this.buffer = "";

            child.stdout.setEncoding("utf8");
            child.stdout.on("data", (chunk: string) => this.onStdout(child, chunk));
            child.stderr.on("data", () => undefined);
            child.on("error", () => {
                if (this.child !== child) return;
                this.crashes++;
                this.child = null;
                this.failActive();
                this.pump();
            });
            child.on("exit", () => {
                if (this.child !== child) return;
                if (this.active) this.crashes++;
                this.child = null;
                this.failActive();
                this.pump();
            });
            return child;
        } catch {
            this.crashes++;
            return null;
        }
    }

    private onStdout(child: cp.ChildProcessWithoutNullStreams, chunk: string): void {
        if (this.child !== child) return;
        this.buffer += chunk;
        for (;;) {
            const nl = this.buffer.indexOf("\n");
            if (nl < 0) break;
            const line = this.buffer.slice(0, nl).trim();
            this.buffer = this.buffer.slice(nl + 1);
            if (!line) continue;
            try {
                const response = JSON.parse(line) as { id?: number; results?: PythonCheckIssue[][] };
                if (typeof response.id !== "number" || !Array.isArray(response.results)) continue;
                if (this.active?.id !== response.id) continue;
                const entry = this.active;
                this.active = null;
                clearTimeout(entry.timer);
                this.crashes = 0;
                entry.resolve(response.results);
                this.pump();
            } catch {
                // Ignore malformed output lines.
            }
        }
    }

    private failActive(): void {
        const entry = this.active;
        if (!entry) return;
        this.active = null;
        clearTimeout(entry.timer);
        entry.resolve(null);
    }

    private killProcess(): void {
        const child = this.child;
        this.child = null;
        this.buffer = "";
        if (!child) return;
        try {
            child.stdin.end();
        } catch {
            // Ignore write errors during shutdown.
        }
        try {
            child.kill();
        } catch {
            // Ignore already-exited processes.
        }
    }

    private stop(): void {
        this.failActive();
        while (this.queue.length > 0) this.queue.shift()!.resolve(null);
        this.killProcess();
    }
}
