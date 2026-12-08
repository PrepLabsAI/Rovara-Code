// A one-line script (`python3 -c`, `node -e`) that a proof may count as READING a document, like `grep -q` (FABLE-FIX-DESIGN-1207 2.8). The AI model writes these scripts and the answer decides what a customer is told is
// PROVEN, so the judgement is an ALLOWLIST, not a list of dangers: the script is split into tokens, a few known read shapes are folded into markers (`open('README.md')`, a list-form read-only `git show`, `sys.exit(`), and
// then every word left must be a known keyword, a known harmless builtin or method, or a name the script itself assigned. Anything else (an import of any other module, an alias, `getattr`, `exec`, `os.popen`, `ctypes`,
// `child_process`, a subscript by name in JavaScript, an f-string or template literal, a write mode, an option that runs code) leaves an unknown word, and the script is not a read-only check. A script also has to be
// able to fail on what it read: every `assert` and exit status depends on the text it read and compares or searches it, and nothing else ends the script. What this cannot see: a comparison that is always true in a
// way no word shows (`t == t + ''`); the same holds for `grep`, so a passing reader proves text and never behaviour (D1). Generic: nothing here names a project or a file.

/** A token of a script: a string literal (its raw text between the quotes), a name, a number, or an operator. */
interface Token { kind: "str" | "name" | "num" | "op"; text: string }

type Language = "python" | "node";

const PY_OPERATORS = ["==", "!=", "<=", ">=", ":=", "(", ")", "[", "]", ",", ".", ":", ";", "=", "<", ">", "+", "-", "*", "%"];
const JS_OPERATORS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "(", ")", "[", "]", ",", ".", ":", ";", "=", "<", ">", "+", "-", "!", "?", "{", "}"];
/** Prefixes of a python string that do not evaluate anything (an f-string runs the code in its braces). */
const PY_STRING_PREFIX = /^(?:[rRuUbB]|[rR][bB]|[bB][rR])?$/u;

/** One string literal from `start` (the quote): its raw text and where it ends, or undefined when it never ends. */
function stringAt(script: string, start: number, quote: string): { text: string; end: number } | undefined {
  const triple = script.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  let at = start + triple.length;
  while (at < script.length) {
    if (script[at] === "\\") { at += 2; continue; }
    if (triple.length === 1 && script[at] === "\n") return undefined;
    if (script.startsWith(triple, at)) return { text: script.slice(start + triple.length, at), end: at + triple.length };
    at += 1;
  }
  return undefined;
}

/** The tokens of a script; a line break outside brackets ends a statement like `;`. Undefined for anything the allowlist has no word for (a backtick, `$`, `@`, `/`, an f-string, an unended string). */
function tokensOf(script: string, language: Language): Token[] | undefined {
  const operators = language === "python" ? PY_OPERATORS : JS_OPERATORS;
  const tokens: Token[] = [];
  let depth = 0;
  let at = 0;
  while (at < script.length) {
    const char = script[at]!;
    if (char === "\n") { if (depth === 0) tokens.push({ kind: "op", text: ";" }); at += 1; continue; }
    if (/\s/u.test(char) || (char === "\\" && script[at + 1] === "\n")) { at += char === "\\" ? 2 : 1; continue; }
    if (language === "python" && char === "#") { while (at < script.length && script[at] !== "\n") at += 1; continue; }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(script.slice(at))?.[0];
    const quoteAt = at + (word?.length ?? 0);
    if (script[quoteAt] === "'" || script[quoteAt] === "\"") {
      // A word glued to a quote is a string prefix: only the ones that evaluate nothing (`f'{...}'` runs code).
      if (word !== undefined && (language === "node" || !PY_STRING_PREFIX.test(word))) return undefined;
      const literal = stringAt(script, quoteAt, script[quoteAt]);
      if (literal === undefined || (language === "node" && literal.text.includes("\n"))) return undefined;
      tokens.push({ kind: "str", text: literal.text });
      at = literal.end;
      continue;
    }
    if (word !== undefined) { tokens.push({ kind: "name", text: word }); at += word.length; continue; }
    const number = /^[0-9][0-9_]*/u.exec(script.slice(at))?.[0];
    if (number !== undefined) { tokens.push({ kind: "num", text: number }); at += number.length; continue; }
    const operator = operators.find((candidate) => script.startsWith(candidate, at));
    if (operator === undefined) return undefined;
    depth += "([{".includes(operator) ? 1 : ")]}".includes(operator) ? -1 : 0;
    tokens.push({ kind: "op", text: operator });
    at += operator.length;
  }
  return tokens;
}

/** Interpreters whose `-c`/`-e` script is judged, by program name. A program given by a path is a system one (`/usr/bin/python3`), never one inside the project (`./venv/bin/python3`, `node_modules/.bin/node`). */
const LANGUAGE_OF: Record<string, Language> = { python: "python", python3: "python", node: "node" };
const SYSTEM_PROGRAM_DIR = /^(?:\/usr\/bin|\/usr\/local\/bin|\/bin|\/opt\/homebrew\/bin)\/[^/]+$/u;
/** Python options before `-c` that only make the run stricter (`-O` would drop every `assert`, so it is not one). */
const SAFE_PYTHON_OPTIONS = new Set(["-I", "-P", "-E", "-s", "-S", "-B", "-u"]);

/** The language and script of a command that is only an interpreter running one script, with no option that loads anything and no variable besides the base commit. */
function scriptOf(command: InlineCommand): { language: Language; script: string } | undefined {
  const { executable, args } = command;
  if (executable.includes("/") && !SYSTEM_PROGRAM_DIR.test(executable)) return undefined;
  const language = LANGUAGE_OF[executable.slice(executable.lastIndexOf("/") + 1)];
  if (language === undefined || !onlyBaseVariable(command.env)) return undefined;
  const flag = args.length - 2;
  if (flag < 0 || !args.slice(0, flag).every((arg) => language === "python" && SAFE_PYTHON_OPTIONS.has(arg))) return undefined;
  const flags = language === "python" ? ["-c"] : ["-e", "--eval", "-p", "--print"];
  return flags.includes(args[flag]!) ? { language, script: args[flag + 1]! } : undefined;
}

/** The check's own variables: none, or only the base commit Rovara sets (`PYTHONPATH`, `NODE_OPTIONS` and the like would load other code). */
const onlyBaseVariable = (env: unknown): boolean => env === undefined || (typeof env === "object" && env !== null && Object.keys(env).every((name) => name === "ROVARA_BASE_SHA"));

/** A command that may be an inline check. `env` is the check's own variables. */
export interface InlineCommand { executable: string; args: readonly string[]; env?: unknown }

/** A path a check may read: inside the repository (not absolute, no `..`, no home). */
const repositoryPath = (path: string): boolean => path.length > 0 && !path.startsWith("/") && !path.startsWith("~") && !path.split("/").includes("..") && !/[\\\0]/u.test(path);

/** git subcommands that only read, and the options they may carry (an option like `--output`, `--ext-diff` or `--textconv` writes or runs a program). */
const GIT_READS = new Set(["show", "cat-file", "diff", "log", "rev-parse", "ls-files"]);
const GIT_SAFE_OPTION = /^(?:--|-[pqsz]|-U[0-9]+|--(?:no-ext-diff|no-textconv|no-color|no-renames|name-only|name-status|stat|numstat|exit-code|quiet|unified=[0-9]+|format=[^\s]*|pretty=[^\s]*))$/u;

/** A word of a git call that names a commit or an object type, not a file: `HEAD`, `HEAD~1`, a commit id, `blob`. (The base commit itself comes from the variable, which is no word here.) */
const GIT_REVISION = /^(?:(?:HEAD|FETCH_HEAD|ORIG_HEAD|[0-9a-f]{7,40})(?:[~^][0-9]*)*|blob|commit|tree)$/u;

/** The state a script is folded into: its spaced text (string literals as `$n`, known shapes as `@MARKERS`), its literals, and the files it reads. */
interface Folded { text: string; strings: string[]; reads: string[] }

/** Python: fold the shapes the allowlist knows. A shape whose literals are not allowed is left as it is, and its words then fail the allowlist. */
function foldPython(folded: Folded): void {
  const value = (ref: string): string => folded.strings[Number(ref.slice(1))]!;
  folded.text = folded.text
    .replace(/(?<=^|; )import ((?:[a-z]+ , )*[a-z]+)(?= ;|$)/gu, (whole, names: string) => (names.split(" , ").every((name) => ["sys", "os", "subprocess", "re", "pathlib"].includes(name)) ? "" : whole))
    .replace(/(?<=^|; )from pathlib import Path(?= ;|$)/gu, "")
    .replace(/\bos \. (?:environ \[ (\$\d+) \]|environ \. get \( (\$\d+) \)|getenv \( (\$\d+) \))/gu, (whole, a?: string, b?: string, c?: string) => (value((a ?? b ?? c)!) === "ROVARA_BASE_SHA" ? "@ENV" : whole))
    .replace(/\bsubprocess \. (?:check_output|run) \( \[ ((?:(?:\$\d+|@ENV)(?: \+ (?:\$\d+|@ENV))* , )*(?:\$\d+|@ENV)(?: \+ (?:\$\d+|@ENV))*) \]((?: , [a-z_]+ = (?:True|\$\d+|subprocess \. DEVNULL))*) \)/gu, (whole, items: string, keywords: string) => (gitRead(items, keywords, value, folded.reads) ? "@GIT" : whole))
    .replace(/\bopen \( (\$\d+)(?: , (\$\d+))?(?: , encoding = \$\d+)? \)/gu, (whole, path: string, mode?: string) => (readOf(value(path), mode === undefined || /^(?:r[bt]?|[bt]r)$/u.test(value(mode)), folded.reads) ? "@READ" : whole))
    .replace(/\b(?:pathlib \. )?Path \( (\$\d+) \) \. read_(?:text|bytes) \( (?:encoding = \$\d+ )?\)/gu, (whole, path: string) => (readOf(value(path), true, folded.reads) ? "@READ" : whole))
    .replace(/\bsys \. exit \(|(?<![.\w] ?)\bexit \(/gu, "@EXIT (")
    .replace(/\bre \. (?:search|match|fullmatch|findall|escape) \(/gu, "@RE (")
    .replace(/\bre \. (?:M|MULTILINE|S|DOTALL|I|IGNORECASE)\b/gu, "@REFLAG");
}

/** Node: `require('fs')` (or `node:fs`), bound to a name or used in place, and `readFileSync(path[, encoding])` on it; `process.exit(` and `process.exitCode =`. */
function foldNode(folded: Folded): void {
  const value = (ref: string): string => folded.strings[Number(ref.slice(1))]!;
  const isFs = (ref: string): boolean => value(ref) === "fs" || value(ref) === "node:fs";
  const aliases = new Set<string>();
  folded.text = folded.text
    .replace(/(?<=^|; )(?:const|let|var) ([A-Za-z_]\w*) = require \( (\$\d+) \)(?= ;|$)/gu, (whole, name: string, ref: string) => { if (!isFs(ref)) return whole; aliases.add(name); return ""; })
    .replace(/\brequire \( (\$\d+) \)/gu, (whole, ref: string) => (isFs(ref) ? "@FS" : whole));
  folded.text = folded.text
    .replace(/(?<![.\w])(@FS|[A-Za-z_]\w*) \. readFileSync \( (\$\d+)(?: , (\$\d+))? \)/gu, (whole, target: string, path: string, encoding?: string) => ((target === "@FS" || aliases.has(target)) && readOf(value(path), encoding === undefined || /^(?:utf-?8|latin1|ascii)$/iu.test(value(encoding)), folded.reads) ? "@READ" : whole))
    .replace(/\bprocess \. exit \(/gu, "@EXIT (")
    .replace(/(?<=^|; )process \. exitCode =/gu, "@EXITCODE =");
}

/** Records a file read when its path is in the repository and the read does not write; false otherwise. */
function readOf(path: string, readOnly: boolean, reads: string[]): boolean {
  if (!readOnly || !repositoryPath(path)) return false;
  reads.push(path);
  return true;
}

/** Whether a list-form git call only reads: `git`, a reading subcommand, safe options, and fixed text or the base commit; records the paths it reads (`rev:path`, or a word after `--`). */
function gitRead(items: string, keywords: string, value: (ref: string) => string, reads: string[]): boolean {
  const parts = items.split(" , ");
  if (parts.length < 2 || value(parts[0]!) !== "git" || !GIT_READS.has(value(parts[1]!))) return false;
  const keywordsOk = keywords.split(" , ").filter((pair) => pair.length > 0).every((pair) => /^(?:text|universal_newlines|check) = True$|^encoding = \$\d+$|^stderr = subprocess \. DEVNULL$/u.test(pair));
  const paths: string[] = [];
  let afterDashes = false;
  for (const part of parts.slice(2)) {
    const text = part.split(" + ").map((piece) => (piece === "@ENV" ? "" : value(piece))).join("");
    if (!afterDashes && text.startsWith("-")) { if (!GIT_SAFE_OPTION.test(text)) return false; afterDashes = text === "--"; continue; }
    if (text.length === 0 || (!afterDashes && !text.includes(":") && GIT_REVISION.test(text))) continue;
    // Any other word is a path the call reads (`rev:path`, a word after `--`, or a bare word such as `README.md`): it counts among the files the check reads.
    const path = !afterDashes && text.includes(":") ? text.slice(text.indexOf(":") + 1) : text;
    if (!repositoryPath(path)) return false;
    paths.push(path);
  }
  if (!keywordsOk) return false;
  reads.push(...paths);
  return true;
}

const PY_KEYWORDS = new Set(["if", "else", "and", "or", "not", "in", "is", "assert", "with", "as", "for", "None"]);
const PY_BUILTINS = new Set(["len", "str", "int", "bool", "any", "all", "sorted", "set", "list", "tuple", "min", "max", "print", "abs", "sum"]);
const JS_KEYWORDS = new Set(["const", "let", "var"]);
/** Methods a check may call on what it read: they look at text and change nothing. */
const METHODS = new Set([
  "read", "readlines", "readline", "decode", "encode", "strip", "rstrip", "lstrip", "splitlines", "split", "rsplit", "endswith", "startswith", "count", "find", "rfind", "index", "rindex", "lower", "upper", "replace", "join",
  "stdout", "group", "seek", "trim", "trimEnd", "trimStart", "endsWith", "startsWith", "includes", "indexOf", "lastIndexOf", "slice", "at", "length", "toString", "toLowerCase", "toUpperCase", "replaceAll",
]);
/** Words that compare or search what was read. */
const COMPARES = /(?:^| )(?:==|!=|===|!==|<|>|<=|>=|in|is|@RE|endswith|startswith|endsWith|startsWith|includes|find|rfind|index|indexOf|lastIndexOf|count)(?= |$)/u;

/** The statements of a folded script, with a `with @READ as name :` head split off as its own statement. */
const statementsOf = (text: string): string[] => text.split(/ ?; ?/u).flatMap((statement) => statement.trim().split(/(?<=^with @READ as [A-Za-z_]\w* :) /u)).map((statement) => statement.trim()).filter((statement) => statement.length > 0);

/** A statement's own name when it assigns one (`name =`, `const name =`, `with @READ as name :`, `name :=` inside), else undefined. */
const assignedName = (statement: string, language: Language): string | undefined =>
  (language === "node" ? /^(?:(?:const|let|var) )?([A-Za-z_]\w*) = /u : /^(?:([A-Za-z_]\w*) = |with @READ as ([A-Za-z_]\w*) :$)/u).exec(statement)?.slice(1).find((name) => name !== undefined);

/** How a statement may begin: an assignment, an `assert` (python), an exit, a `with` that reads, a print, or a method call on a name (`f.seek(-100, 2)`; the method is judged with the other words). Any other head (`if`, `for`, `try`, `raise`, `import`, a bare call) is refused. */
const STATEMENT_HEAD: Record<Language, RegExp> = {
  python: /^(?:[A-Za-z_]\w* = |assert |@EXIT \( |with @READ as [A-Za-z_]\w* :$|print \( |[A-Za-z_]\w* \. [A-Za-z_]\w* \( )/u,
  node: /^(?:(?:const |let |var )?[A-Za-z_]\w* = |@EXIT \( |@EXITCODE = )/u,
};

/** Whether every word left is allowed: a marker, a literal, a number, an operator, a keyword, a builtin, a method after `.`, or a name the script assigned (none starts with `_`). */
function wordsAllowed(statements: readonly string[], language: Language, locals: ReadonlySet<string>): boolean {
  const keywords = language === "python" ? PY_KEYWORDS : JS_KEYWORDS;
  return statements.every((statement) => STATEMENT_HEAD[language].test(statement) && statement.split(" ").every((word, index, words) => {
    if (/^(?:@(?:ENV|GIT|READ|EXIT|EXITCODE|RE|REFLAG)|\$\d+|[0-9][0-9_]*)$/u.test(word)) return true;
    if (!/^[A-Za-z_]/u.test(word)) return language === "python" || word !== "[" || /^[0-9]+$/u.test(words[index + 1] ?? "");
    if (word.startsWith("_")) return false;
    if (words[index - 1] === ".") return METHODS.has(word);
    return keywords.has(word) || (language === "python" && PY_BUILTINS.has(word)) || locals.has(word);
  }));
}

/** The words before the first comma outside brackets (an `assert`'s condition, without its message). */
function beforeTopLevelComma(text: string): string {
  const words = text.split(" ");
  let depth = 0;
  const kept: string[] = [];
  for (const word of words) {
    if (word === "," && depth === 0) break;
    depth += word === "(" || word === "[" ? 1 : word === ")" || word === "]" ? -1 : 0;
    kept.push(word);
  }
  return kept.join(" ");
}

/** The argument of each `@EXIT (` call (to its closing bracket), each `@EXITCODE =` value, and each `assert` condition. */
function failurePoints(statements: readonly string[]): string[] {
  const points: string[] = [];
  for (const statement of statements) {
    if (statement.startsWith("assert ")) points.push(beforeTopLevelComma(statement.slice("assert ".length)));
    if (statement.startsWith("@EXITCODE = ")) points.push(statement.slice("@EXITCODE = ".length));
    const words = statement.split(" ");
    for (let index = 0; index < words.length; index += 1) {
      if (words[index] !== "@EXIT" || words[index + 1] !== "(") continue;
      let depth = 0;
      const argument: string[] = [];
      for (const word of words.slice(index + 2)) {
        if (word === ")" && depth === 0) break;
        depth += word === "(" || word === "[" ? 1 : word === ")" || word === "]" ? -1 : 0;
        argument.push(word);
      }
      points.push(argument.join(" "));
    }
  }
  return points;
}

/** A conditional status (`0 if C else 1`, `C ? 0 : 1`): two different whole numbers around a condition. Other statuses are the condition itself. */
function conditionOf(point: string): string | undefined {
  const python = /^([0-9]+) if (.+) else ([0-9]+)$/u.exec(point);
  const node = /^(.+) \? ([0-9]+) : ([0-9]+)$/u.exec(point);
  if (python !== null) return python[1] === python[3] ? undefined : python[2];
  if (node !== null) return node[2] === node[3] ? undefined : node[1];
  return /(?:^| )(?:if|else|\?)(?: |$)/u.test(point) ? undefined : point;
}

/** Whether a failure point depends on what was read, compares or searches it, and is not a comparison of a thing with itself. */
function canFailOnText(point: string, tainted: ReadonlySet<string>, strings: readonly string[]): boolean {
  const condition = conditionOf(point);
  if (condition === undefined || condition.length === 0) return false;
  const words = condition.split(" ");
  const dependsOnText = words.some((word, index) => tainted.has(word) && words[index - 1] !== ".");
  const selfCompared = /(?:^| )([^ ]+) (?:==|!=|===|!==|in|is) \1(?= |$)/u.test(condition);
  // The condition names the text it expects (a non-empty literal: `len(t) >= 0` or `'' in t` expects nothing), and no `or` adds a constant that makes it always true.
  const expectsText = words.some((word) => /^\$\d+$/u.test(word) && strings[Number(word.slice(1))]!.length > 0);
  const constantOr = /(?:^| )(?:or|\|\|) (?:[0-9]+|\$\d+|None)(?= |$)/u.test(condition);
  return dependsOnText && expectsText && COMPARES.test(condition) && !selfCompared && !constantOr;
}

/** Names a script may not assign: every keyword, builtin and module the allowlist reads by name. */
const RESERVED = new Set([...PY_KEYWORDS, ...PY_BUILTINS, ...JS_KEYWORDS, "True", "False", "exit", "open", "Path", "sys", "os", "re", "subprocess", "pathlib", "process", "require", "fs"]);

/** The judged form of an inline read check: the files it reads, or undefined when it is not one. */
function inlineReadCheckOf(command: InlineCommand): { reads: string[] } | undefined {
  const source = scriptOf(command);
  const tokens = source === undefined ? undefined : tokensOf(source.script, source.language);
  if (source === undefined || tokens === undefined) return undefined;
  const folded: Folded = { text: "", strings: [], reads: [] };
  folded.text = tokens.map((token) => (token.kind === "str" ? `$${folded.strings.push(token.text) - 1}` : token.text)).join(" ");
  if (source.language === "python") foldPython(folded); else foldNode(folded);
  const statements = statementsOf(folded.text);
  const locals = new Set<string>();
  const tainted = new Set(["@READ", "@GIT"]);
  for (const statement of statements) {
    const name = assignedName(statement, source.language);
    // A comprehension's own name (`[l for l in t.splitlines()]`) is a name the script assigned too.
    const loopNames = [...statement.matchAll(/ for ([A-Za-z_]\w*) in /gu)].map((match) => match[1]!);
    // A name the script assigns may not hide a word the allowlist gives a meaning (`exit = print` would make every exit status 0): such a script is refused.
    if ([name, ...loopNames].some((own) => own !== undefined && RESERVED.has(own))) return undefined;
    for (const own of [name, ...loopNames]) if (own !== undefined && !own.startsWith("_")) locals.add(own);
    if (name !== undefined && statement.split(" ").some((word) => tainted.has(word))) tainted.add(name);
    for (const own of loopNames) tainted.add(own);
  }
  const points = failurePoints(statements);
  const readsFile = statements.some((statement) => statement.split(" ").includes("@READ"));
  if (!readsFile || points.length === 0 || !wordsAllowed(statements, source.language, locals) || !points.every((point) => canFailOnText(point, tainted, folded.strings))) return undefined;
  return { reads: [...new Set(folded.reads)] };
}

/**
 * Whether a one-line script (`python3 -c`, `node -e`) is a read-only CHECK of a file's text, like `grep -q`: every word of it is on the allowlist (it reads files in the repository, may read the base version with a list-form
 * read-only `git` call, and calls nothing else), and every way it can end (an `assert`, an exit status) depends on comparing or searching what it read. Ruby, perl and any other interpreter are not judged and never count.
 */
export function inlineScriptIsReadOnlyCheck(command: InlineCommand): boolean {
  return inlineReadCheckOf(command) !== undefined;
}

/** The files an inline read check reads (its `open('README.md')`, `readFileSync`, `Path(...).read_text()` and the paths of its `git show rev:path`). Empty for any command that is not one. */
export function inlineScriptReadPaths(command: InlineCommand): string[] {
  return inlineReadCheckOf(command)?.reads ?? [];
}
