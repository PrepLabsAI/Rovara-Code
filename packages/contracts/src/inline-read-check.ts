// A one-line script (`python3 -c`, `node -e`) that a proof may count as READING a document, like `grep -q` (FABLE-FIX-DESIGN-1207 2.8). The AI model writes these scripts and the answer decides what a customer is told is
// PROVEN, so the judgement is a small GRAMMAR, not a list of dangers. The script is split into tokens; a few known read shapes are folded into markers (`open('README.md')`, `Path(..).read_text()`, `readFileSync`, a list-form
// read-only `git show`, `sys.exit(`, `re.search(`); then every statement must be one of: an import of sys/os/subprocess/re/pathlib (python), `name = <view>`, `with open(..) as f:`, `assert <condition>[, 'message']`,
// `print(<views and literals>)`, or an exit whose status is a condition. A VIEW is a read (or a name bound to one, earlier in the script) followed only by methods that look at text (`.read()`, `.strip('\n')`, `.splitlines()`,
// `[-1]`), optionally joined by `+` to string literals. A CONDITION is one or more ATOMS joined by `and`: `'x' in <view>`, `<view> == <view or literal>`, `<view>.endswith('x')`, `re.search('x', <view>)`,
// `<view>.count('x') >= 1`. Nothing else is a word the script may say, so no name, builtin or attribute outside this list can be reached (no `exec`, no `getattr`, no `Function`, no rebinding of a word the grammar reads).
// Why each atom can fail on what was read: every positive atom (`in`, `==`, a search) is false on an empty file, so the text has to contain the literal it names; a literal may stand on one side only, and the two sides of a
// comparison never read the same file (`t == t + ''` and `'x' in t + 'x'` are refused); a number compared with a count or a position must be inside what the count can be (`t.count('x') >= 0` is refused). The direction counts:
// a script passes on an `assert`/`0 if C else 1` only when C is true, so C is positive atoms; it passes on `sys.exit(C)`/`1 if C else 0` only when C is false, so C is ONE negative atom (`t != 'x'`, `'x' not in t`). A wrong
// type (bytes against a str literal) can then only make the script fail. What this cannot see: whether the literal is the one the requirement names (a weak `'e' in t` passes), the same as for `grep`; and the program and
// environment the runner resolves (`python3` on PATH, `NODE_OPTIONS` from the project's container) are trusted the way `grep` is. A passing reader proves text and never behaviour (D1). Generic: nothing here names a project.

/** A token of a script: a string literal (its raw text between the quotes), a name, a number, or an operator. */
interface Token { kind: "str" | "name" | "num" | "op"; text: string }

type Language = "python" | "node";

const PY_OPERATORS = ["==", "!=", "<=", ">=", "(", ")", "[", "]", ",", ".", ":", ";", "=", "<", ">", "+", "-"];
const JS_OPERATORS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "(", ")", "[", "]", ",", ".", ":", ";", "=", "<", ">", "+", "-", "!", "?"];
/** Prefixes of a python string that do not evaluate anything (an f-string runs the code in its braces). */
const PY_STRING_PREFIX = /^(?:[rRuUbB]|[rR][bB]|[bB][rR])?$/u;

/** One string literal from `start` (the quote): its raw text and where it ends, or undefined when it never ends or joins lines (a backslash before a line break makes an empty literal look non-empty). */
function stringAt(script: string, start: number, quote: string): { text: string; end: number } | undefined {
  const triple = script.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  let at = start + triple.length;
  while (at < script.length) {
    if (script[at] === "\\") {
      if (script[at + 1] === "\n" || script[at + 1] === "\r") return undefined;
      at += 2;
      continue;
    }
    if (triple.length === 1 && script[at] === "\n") return undefined;
    if (script.startsWith(triple, at)) return { text: script.slice(start + triple.length, at), end: at + triple.length };
    at += 1;
  }
  return undefined;
}

/** The token at `at` that is a word, a number or an operator (strings are read by the caller). */
function plainTokenAt(script: string, at: number, operators: readonly string[]): Token | undefined {
  const word = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(script.slice(at))?.[0];
  if (word !== undefined) return { kind: "name", text: word };
  // A number glued to a letter or a dot (`1j`, `0x1`, `1.5`, `1_0`) is no number the grammar reads.
  const number = /^[0-9]+(?![A-Za-z0-9_.])/u.exec(script.slice(at))?.[0];
  if (number !== undefined) return { kind: "num", text: number };
  const operator = operators.find((candidate) => script.startsWith(candidate, at));
  return operator === undefined ? undefined : { kind: "op", text: operator };
}

/** Where blank space, a joined line (python `\` at a line end) or a python comment starting at `at` ends; `at` itself when none starts there. Only a space and a tab are blank (`\r`, `\f` and unicode spaces are refused). */
function skippedTo(script: string, at: number, language: Language): number {
  const char = script[at];
  if (char === " " || char === "\t") return at + 1;
  if (language !== "python") return at;
  if (char === "\\" && script[at + 1] === "\n") return at + 2;
  if (char !== "#") return at;
  const end = script.indexOf("\n", at);
  return end < 0 ? script.length : end;
}

/** The string literal at `at` (after its prefix word, if any) and where it ends; undefined when none starts there, null when one does that the grammar refuses (`f'{...}'` runs code). */
function literalAt(script: string, at: number, language: Language): { token: Token; end: number } | null | undefined {
  const word = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(script.slice(at))?.[0];
  const quoteAt = at + (word?.length ?? 0);
  const quote = script[quoteAt];
  if (quote !== "'" && quote !== "\"") return undefined;
  if (word !== undefined && (language === "node" || !PY_STRING_PREFIX.test(word))) return null;
  const literal = stringAt(script, quoteAt, quote);
  if (literal === undefined || (language === "node" && literal.text.includes("\n"))) return null;
  return { token: { kind: "str", text: literal.text }, end: literal.end };
}

/** How a token changes the bracket depth. */
const depthOf = (token: Token): number => (token.kind !== "op" ? 0 : token.text === "(" || token.text === "[" ? 1 : token.text === ")" || token.text === "]" ? -1 : 0);

/** The tokens of a script; a line break outside brackets ends a statement like `;`. Undefined for anything the grammar has no word for (a backtick, `$`, `@`, `/`, `#` in node, an f-string, an unended string). */
function tokensOf(script: string, language: Language): Token[] | undefined {
  const operators = language === "python" ? PY_OPERATORS : JS_OPERATORS;
  const tokens: Token[] = [];
  let depth = 0;
  let at = 0;
  while (at < script.length) {
    if (script[at] === "\n") { if (depth === 0) tokens.push({ kind: "op", text: ";" }); at += 1; continue; }
    const after = skippedTo(script, at, language);
    if (after !== at) { at = after; continue; }
    const literal = literalAt(script, at, language);
    const token = literal === null ? undefined : literal?.token ?? plainTokenAt(script, at, operators);
    if (token === undefined) return undefined;
    depth += depthOf(token);
    tokens.push(token);
    at = literal?.end ?? at + token.text.length;
  }
  return tokens;
}

/** Interpreters whose `-c`/`-e` script is judged, by program name. A program given by a path is a system one (`/usr/bin/python3`), never one inside the project (`./venv/bin/python3`, `node_modules/.bin/node`). */
const LANGUAGE_OF: Record<string, Language> = { python: "python", python3: "python", node: "node" };
const SYSTEM_PROGRAM_DIR = /^(?:\/usr\/bin|\/usr\/local\/bin|\/bin|\/opt\/homebrew\/bin)\/[^/]+$/u;
/** Python options before `-c` that only make the run stricter (`-O` would drop every `assert`, so it is not one). */
const SAFE_PYTHON_OPTIONS = new Set(["-I", "-P", "-E", "-s", "-S", "-B", "-u"]);
/** Python options that keep the current folder (and so a module the repository holds) off the import path. */
const ISOLATING_PYTHON_OPTIONS = new Set(["-I", "-P"]);

/** The language, script and options of a command that is only an interpreter running one script, with no option that loads anything and no variable besides the base commit. */
function scriptOf(command: InlineCommand): { language: Language; script: string; options: readonly string[] } | undefined {
  const { executable, args } = command;
  if (executable.includes("/") && !SYSTEM_PROGRAM_DIR.test(executable)) return undefined;
  const language = LANGUAGE_OF[executable.slice(executable.lastIndexOf("/") + 1)];
  if (language === undefined || !onlyBaseVariable(command.env)) return undefined;
  const flag = args.length - 2;
  if (flag < 0 || !args.slice(0, flag).every((arg) => language === "python" && SAFE_PYTHON_OPTIONS.has(arg))) return undefined;
  const flags = language === "python" ? ["-c"] : ["-e", "--eval", "-p", "--print"];
  return flags.includes(args[flag]!) ? { language, script: args[flag + 1]!, options: args.slice(0, flag) } : undefined;
}

/** The check's own variables: none, or only the base commit Rovara sets (`PYTHONPATH`, `NODE_OPTIONS` and the like would load other code). */
const onlyBaseVariable = (env: unknown): boolean => env === undefined || (typeof env === "object" && env !== null && Object.keys(env).every((name) => name === "ROVARA_BASE_SHA"));

/** A command that may be an inline check. `env` is the check's own variables. */
export interface InlineCommand { executable: string; args: readonly string[]; env?: unknown }

/** A path a check may read: inside the repository (not absolute, no `..`, no home). */
const repositoryPath = (path: string): boolean => path.length > 0 && !path.startsWith("/") && !path.startsWith("~") && !path.split("/").includes("..") && !/[\\\0]/u.test(path);
/** One spelling per file (`./README.md` and `README.md` are one file), so two reads of it are seen as one source. */
const samePath = (path: string): string => path.split("/").filter((part) => part !== "" && part !== ".").join("/");

/** git subcommands that only read, and the options they may carry (an option like `--output`, `--ext-diff` or `--textconv` writes or runs a program). */
const GIT_READS = new Set(["show", "cat-file", "diff", "log", "rev-parse", "ls-files"]);
const GIT_SAFE_OPTION = /^(?:--|-[pqsz]|-U[0-9]+|--(?:no-ext-diff|no-textconv|no-color|no-renames|name-only|name-status|stat|numstat|exit-code|quiet|unified=[0-9]+|format=[^\s]*|pretty=[^\s]*))$/u;

/** A word of a git call that names a commit or an object type, not a file: `HEAD`, `HEAD~1`, a commit id, `blob`. (The base commit itself comes from the variable, which is no word here.) */
const GIT_REVISION = /^(?:(?:HEAD|FETCH_HEAD|ORIG_HEAD|[0-9a-f]{7,40})(?:[~^][0-9]*)*|blob|commit|tree)$/u;

/**
 * The state a script is folded into: its spaced text (string literals as `$n`, known shapes as markers), its literals, the files it reads, and the SOURCES of each read marker (`@R0`, `@G1` index `sources`), so that two reads
 * of one text are known to be one: `file:README.md` for the file as it is now (also `git show HEAD:README.md`, which holds the same text once the change is committed), `base:README.md` for it at the base commit, and
 * `git:<words>` for other git output.
 */
interface Folded { text: string; strings: string[]; reads: string[]; sources: string[][]; pathImports: boolean }

/** A marker for one read of `sources`. */
function markerOf(folded: Folded, kind: "R" | "G", sources: string[]): string {
  folded.sources.push(sources);
  return `@${kind}${folded.sources.length - 1}`;
}

/** Python modules a script may import; all but `sys` and `os` (loaded before any script runs) are looked up on the import path, where a file the repository holds (`re.py`) would come first without `-I`/`-P`. */
const PY_IMPORTS = new Set(["sys", "os", "subprocess", "re", "pathlib"]);

/** Python: fold the shapes the grammar knows. A shape whose literals are not allowed is left as it is, and its words then fail the grammar. */
function foldPython(folded: Folded): void {
  const value = (ref: string): string => folded.strings[Number(ref.slice(1))]!;
  folded.text = folded.text
    .replace(/(?<=^|; )import ((?:[a-z]+ , )*[a-z]+)(?= ;|$)/gu, (whole, names: string) => {
      if (!names.split(" , ").every((name) => PY_IMPORTS.has(name))) return whole;
      folded.pathImports ||= names.split(" , ").some((name) => name !== "sys" && name !== "os");
      return "";
    })
    .replace(/(?<=^|; )from pathlib import Path(?= ;|$)/gu, () => { folded.pathImports = true; return ""; })
    .replace(/\bos \. (?:environ \[ (\$\d+) \]|environ \. get \( (\$\d+) \)|getenv \( (\$\d+) \))/gu, (whole, a?: string, b?: string, c?: string) => (value((a ?? b ?? c)!) === "ROVARA_BASE_SHA" ? "@ENV" : whole))
    .replace(/\bsubprocess \. (?:check_output|run) \( \[ ((?:(?:\$\d+|@ENV)(?: \+ (?:\$\d+|@ENV))* , )*(?:\$\d+|@ENV)(?: \+ (?:\$\d+|@ENV))*) \]((?: , [a-z_]+ = (?:True|\$\d+|subprocess \. DEVNULL))*) \)/gu, (whole, items: string, keywords: string) => gitRead(items, keywords, value, folded) ?? whole)
    .replace(/\bopen \( (\$\d+)(?: , (\$\d+))?(?: , encoding = \$\d+)? \)/gu, (whole, path: string, mode?: string) => readOf(value(path), mode === undefined || /^(?:r[bt]?|[bt]r)$/u.test(value(mode)), folded) ?? whole)
    .replace(/\b(?:pathlib \. )?Path \( (\$\d+) \) \. read_(?:text|bytes) \( (?:encoding = \$\d+ )?\)/gu, (whole, path: string) => readOf(value(path), true, folded) ?? whole)
    .replace(/\bsys \. exit \(|(?<![.\w] ?)\bexit \(/gu, "@EXIT (")
    .replace(/\bre \. (?:search|match|fullmatch|findall) \(/gu, "@RE (")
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
    .replace(/(?<![.\w])(@FS|[A-Za-z_]\w*) \. readFileSync \( (\$\d+)(?: , (\$\d+))? \)/gu, (whole, target: string, path: string, encoding?: string) => ((target === "@FS" || aliases.has(target)) ? readOf(value(path), encoding === undefined || /^(?:utf-?8|latin1|ascii)$/iu.test(value(encoding)), folded) : undefined) ?? whole)
    .replace(/\bprocess \. exit \(/gu, "@EXIT (")
    .replace(/(?<=^|; )process \. exitCode =/gu, "@EXITCODE =");
}

/** The marker of a file read when its path is in the repository and the read does not write; undefined otherwise. */
function readOf(path: string, readOnly: boolean, folded: Folded): string | undefined {
  if (!readOnly || !repositoryPath(path)) return undefined;
  folded.reads.push(path);
  return markerOf(folded, "R", [`file:${samePath(path)}`]);
}

/** The marker of a list-form git call that only reads (`git`, a reading subcommand, safe options, fixed text or the base commit), recording the paths it reads (`rev:path`, or a word after `--`); undefined otherwise. */
function gitRead(items: string, keywords: string, value: (ref: string) => string, folded: Folded): string | undefined {
  const parts = items.split(" , ");
  if (parts.length < 2 || value(parts[0]!) !== "git" || !GIT_READS.has(value(parts[1]!))) return undefined;
  const keywordsOk = keywords.split(" , ").filter((pair) => pair.length > 0).every((pair) => /^(?:text|universal_newlines|check) = True$|^encoding = \$\d+$|^stderr = subprocess \. DEVNULL$/u.test(pair));
  const words = parts.map((part) => part.split(" + ").map((piece) => (piece === "@ENV" ? BASE_WORD : value(piece))).join(""));
  const read = keywordsOk ? gitPathsOf(words) : undefined;
  if (read === undefined) return undefined;
  folded.reads.push(...read.paths);
  return markerOf(folded, "G", [`git:${words.join(" ")}`, ...read.sources]);
}

/** The paths the words after `git <subcommand>` read and what each holds, or undefined when an option is not a safe one or a path leaves the repository. */
function gitPathsOf(words: readonly string[]): { paths: string[]; sources: string[] } | undefined {
  const paths: string[] = [];
  const sources: string[] = [];
  let afterDashes = false;
  for (const word of words.slice(2)) {
    const text = word.replace(BASE_VARIABLE, "");
    if (!afterDashes && text.startsWith("-")) { if (!GIT_SAFE_OPTION.test(text)) return undefined; afterDashes = text === "--"; continue; }
    if (text.length === 0 || (!afterDashes && !text.includes(":") && GIT_REVISION.test(text))) continue;
    // Any other word is a path the call reads (`rev:path`, a word after `--`, or a bare word such as `README.md`): it counts among the files the check reads.
    const path = afterDashes ? text : text.slice(text.indexOf(":") + 1);
    if (!repositoryPath(path)) return undefined;
    paths.push(path);
    sources.push(gitSourceOf(words[1]!, word, path));
  }
  return { paths, sources };
}

/** The base commit in a git word: the variable read from the environment, or `$ROVARA_BASE_SHA` written in the text (Rovara puts the commit there before the check runs). */
const BASE_WORD = "$ROVARA_BASE_SHA";
const BASE_VARIABLE = /\$(?:ROVARA_BASE_SHA|\{ROVARA_BASE_SHA\})(?![A-Za-z0-9_])/gu;
/**
 * What a path of a git call holds. `show`/`cat-file` at the base commit: the base text; at any other revision (`HEAD`): the file's text as the change left it, so comparing it with the file is comparing the file with itself. A
 * `diff` reads the file as it is now.
 */
function gitSourceOf(subcommand: string, word: string, path: string): string {
  const base = word.search(BASE_VARIABLE) >= 0;
  if (subcommand === "show" || subcommand === "cat-file") return `${base ? "base" : "file"}:${samePath(path)}`;
  return subcommand === "diff" ? `file:${samePath(path)}` : `git:${samePath(path)}`;
}

/** What a name the script bound (or a side of a comparison) holds: the sources it was read from (none for a literal alone), and whether a string literal was joined into it. */
interface Value { sources: ReadonlySet<string>; literal: boolean }

/** The grammar's state while it reads a script's statements in order: a name is known only AFTER the statement that binds it. */
interface Scope { language: Language; strings: readonly string[]; sources: readonly string[][]; names: Map<string, Value>; used: Set<string> | undefined }

/** How a view method's argument may look: none at all, only white space (`strip('\n')`: a longer set could strip the text away), any non-empty text, or an encoding name. Each may also be left out. */
type ArgumentKind = "none" | "space" | "text" | "encoding";
/** Methods that LOOK at what was read and keep it what was read. */
const VIEW_METHODS: Record<Language, ReadonlyMap<string, ArgumentKind>> = {
  python: new Map([["read", "none"], ["readline", "none"], ["readlines", "none"], ["splitlines", "none"], ["lower", "none"], ["upper", "none"], ["strip", "space"], ["rstrip", "space"], ["lstrip", "space"], ["split", "text"], ["rsplit", "text"], ["decode", "encoding"]]),
  node: new Map([["trim", "none"], ["trimEnd", "none"], ["trimStart", "none"], ["toLowerCase", "none"], ["toUpperCase", "none"], ["split", "text"], ["toString", "encoding"]]),
};
/** Attributes that are views too (the output of `subprocess.run(..., text=True)`). */
const VIEW_ATTRIBUTES: Record<Language, ReadonlySet<string>> = { python: new Set(["stdout"]), node: new Set() };
const ARGUMENT: Record<ArgumentKind, RegExp> = { none: /^(?!)/u, space: /^(?:\\[nrt]| |\t)+$/u, text: /^.+$/su, encoding: /^[A-Za-z0-9_-]+$/u };

/** The raw text of a non-empty string literal word (`$n`), else undefined. */
function literalOf(word: string | undefined, scope: Scope): string | undefined {
  const text = word !== undefined && /^\$\d+$/u.test(word) ? scope.strings[Number(word.slice(1))] : undefined;
  return text === undefined || text.length === 0 ? undefined : text;
}

/** Where one suffix of a view ends (`.strip('\n')`, `.stdout`, `[-1]`), or undefined when the words there are no view suffix. */
function suffixEnd(words: readonly string[], at: number, scope: Scope): number | undefined {
  if (words[at] === "[") return indexEnd(words, at);
  if (words[at] !== ".") return undefined;
  const name = words[at + 1] ?? "";
  if (VIEW_ATTRIBUTES[scope.language].has(name)) return words[at + 2] === "(" ? undefined : at + 2;
  const kind = VIEW_METHODS[scope.language].get(name);
  if (kind === undefined || words[at + 2] !== "(") return undefined;
  if (words[at + 3] === ")") return at + 4;
  const argument = literalOf(words[at + 3], scope);
  return argument !== undefined && ARGUMENT[kind].test(argument) && words[at + 4] === ")" ? at + 5 : undefined;
}

/** Where an index (`[0]`, `[-1]`; no slice) that starts at `at` ends, or undefined. */
function indexEnd(words: readonly string[], at: number): number | undefined {
  const index = words[at + 1] === "-" ? at + 2 : at + 1;
  return /^[0-9]+$/u.test(words[index] ?? "") && words[index + 1] === "]" ? index + 2 : undefined;
}

/** A term at `at`: a non-empty literal, or a read or bound name with view suffixes; its value and where it ends. */
function termAt(words: readonly string[], at: number, scope: Scope): { end: number; value: Value } | undefined {
  if (literalOf(words[at], scope) !== undefined) return { end: at + 1, value: { sources: new Set(), literal: true } };
  const marker = /^@[RG](\d+)$/u.exec(words[at] ?? "");
  const value: Value | undefined = marker !== null ? { sources: new Set(scope.sources[Number(marker[1])]), literal: false } : scope.names.get(words[at] ?? "");
  if (value === undefined) return undefined;
  for (const source of value.sources) scope.used?.add(source);
  let end = at + 1;
  for (let next = suffixEnd(words, end, scope); next !== undefined; next = suffixEnd(words, end, scope)) end = next;
  return { end, value };
}

/** The value of words that are exactly terms joined by `+`, else undefined. */
function sideOf(words: readonly string[], scope: Scope): Value | undefined {
  const sources = new Set<string>();
  let literal = false;
  let at = 0;
  while (at < words.length) {
    const term = at === 0 || words[at] === "+" ? termAt(words, at === 0 ? 0 : at + 1, scope) : undefined;
    if (term === undefined) return undefined;
    for (const source of term.value.sources) sources.add(source);
    literal ||= term.value.literal;
    at = term.end;
  }
  return at === 0 ? undefined : { sources, literal };
}

/**
 * Which way an atom can go. `positive`: true only when the text holds what it names (false on an empty file); `negative`: the opposite; `both`: a count or position compared with a number inside its range. Undefined when the
 * words are no atom.
 */
type Sign = "positive" | "negative" | "both";

/** Comparison words by language: each with the sign it gives. `in` must have a literal alone on its left (`t[0] in 'abc…'` could hold for every file). */
const COMPARISONS: Record<Language, Readonly<Record<string, "eq" | "ne" | "in" | "notin" | "order">>> = {
  python: { "==": "eq", "!=": "ne", in: "in", "not in": "notin", "<": "order", "<=": "order", ">": "order", ">=": "order" },
  node: { "===": "eq", "==": "eq", "!==": "ne", "!=": "ne", "<": "order", "<=": "order", ">": "order", ">=": "order" },
};
/** Methods that count or find a literal, with the least value each can return (`find` gives -1 when the literal is absent, `index` raises). */
const NUMBER_METHODS: Record<Language, Readonly<Record<string, number>>> = {
  python: { count: 0, find: -1, rfind: -1, index: 0, rindex: 0 },
  node: { indexOf: -1, lastIndexOf: -1 },
};
const SEARCH_METHODS: Record<Language, ReadonlySet<string>> = { python: new Set(["endswith", "startswith"]), node: new Set(["endsWith", "startsWith", "includes"]) };

/** The one comparison word of an atom (`not in` is one) and where it stands; undefined when there is none or more than one (a chain like `'x' in t != 'y'`). */
function comparisonIn(words: readonly string[], language: Language): { at: number; width: number; word: string } | undefined {
  const found: Array<{ at: number; width: number; word: string }> = [];
  for (let at = 0; at < words.length; at += 1) {
    const pair = `${words[at]} ${words[at + 1]}`;
    if (language === "python" && pair === "not in") { found.push({ at, width: 2, word: pair }); at += 1; continue; }
    if (Object.hasOwn(COMPARISONS[language], words[at]!)) found.push({ at, width: 1, word: words[at]! });
  }
  return found.length === 1 ? found[0] : undefined;
}

/** A whole number as the grammar writes it (`3`, `- 1`), else undefined. */
function numberOf(words: readonly string[]): number | undefined {
  const negative = words[0] === "-";
  const digits = words.slice(negative ? 1 : 0);
  return digits.length === 1 && /^[0-9]+$/u.test(digits[0]!) ? (negative ? -1 : 1) * Number(digits[0]) : undefined;
}

/** `<view>.count('x') >= 1` and the like: two-sided only when the number is inside what the method returns, and the comparison is not true at every value (`>= least`) nor false at every value (`< least`). */
function numberAtomOk(left: readonly string[], word: string, number: number, scope: Scope): boolean {
  const end = left.length - 5;
  const least = Object.hasOwn(NUMBER_METHODS[scope.language], left[end + 1] ?? "") ? NUMBER_METHODS[scope.language][left[end + 1]!] : undefined;
  const view = end > 0 ? sideOf(left.slice(0, end), scope) : undefined;
  if (least === undefined || view === undefined || view.literal || view.sources.size === 0) return false;
  if (left[end] !== "." || left[end + 2] !== "(" || literalOf(left[end + 3], scope) === undefined || left[end + 4] !== ")" || number < least) return false;
  return !((word === ">=" || word === "<") && number === least);
}

/** `'x' in t`, `n == b.rstrip('\n') + 'x'`, `t != 'x'`: a literal on one side only, a read on the other, never one source on both sides. */
function textAtomSign(kind: "eq" | "ne" | "in" | "notin", left: Value, right: Value): Sign | undefined {
  if (left.literal && right.literal) return undefined;
  if (!left.literal && !right.literal) return undefined;
  if ((kind === "in" || kind === "notin") && left.sources.size > 0) return undefined;
  if (right.sources.size === 0 && left.sources.size === 0) return undefined;
  if ([...left.sources].some((source) => right.sources.has(source))) return undefined;
  return kind === "eq" || kind === "in" ? "positive" : "negative";
}

/** The sign of a comparison atom, or undefined. */
function comparisonSign(words: readonly string[], scope: Scope): Sign | undefined {
  const comparison = comparisonIn(words, scope.language);
  if (comparison === undefined) return undefined;
  const kind = COMPARISONS[scope.language][comparison.word]!;
  const left = words.slice(0, comparison.at);
  const right = words.slice(comparison.at + comparison.width);
  const number = numberOf(right);
  if (number !== undefined) return numberAtomOk(left, comparison.word, number, scope) && kind !== "in" && kind !== "notin" ? "both" : undefined;
  if (kind === "order") return undefined;
  const leftValue = sideOf(left, scope);
  const rightValue = sideOf(right, scope);
  return leftValue === undefined || rightValue === undefined ? undefined : textAtomSign(kind, leftValue, rightValue);
}

/** `<view>.endswith('x')` or `re.search('x', <view>[, re.M])`: positive, or undefined. */
function searchSign(words: readonly string[], scope: Scope): Sign | undefined {
  if (words[0] === "@RE") return regexSearchOk(words, scope) ? "positive" : undefined;
  const end = words.length - 5;
  const view = end > 0 ? sideOf(words.slice(0, end), scope) : undefined;
  const shape = words[end] === "." && SEARCH_METHODS[scope.language].has(words[end + 1]!) && words[end + 2] === "(" && literalOf(words[end + 3], scope) !== undefined && words[end + 4] === ")";
  return shape && view !== undefined && !view.literal && view.sources.size > 0 ? "positive" : undefined;
}

/** `@RE ( 'pattern' , view [, @REFLAG] )` with a pattern that needs a letter or digit of its own to match. */
function regexSearchOk(words: readonly string[], scope: Scope): boolean {
  const flagged = words.length >= 3 && words[words.length - 3] === "," && words[words.length - 2] === "@REFLAG";
  const body = words.slice(0, flagged ? -3 : -1);
  if (words[1] !== "(" || words[3] !== "," || words[words.length - 1] !== ")") return false;
  const pattern = literalOf(words[2], scope);
  const view = sideOf(body.slice(4), scope);
  return pattern !== undefined && patternNeedsText(pattern) && view !== undefined && !view.literal && view.sources.size > 0;
}

/**
 * Whether a regular expression can only match text holding a letter or digit it names: no alternation or optional part (`|`, `?`, `*`, `{`), no escape that could spell one (`\x7c`), and one letter or digit outside a
 * character class and not right after a backslash (`.*`, `[\s\S]` and `\w+` match nearly anything).
 */
function patternNeedsText(pattern: string): boolean {
  // A `]` after a backslash or first in a class (`[]a]`, `[\]a]`) does not end the class, which would hide a class of everything (`[]\s\Sa]`): such a pattern is refused.
  if (/[|?*{]|\\[xuUN0-7]|\\\]|\[\^?\]/u.test(pattern)) return false;
  // The pattern is the literal's raw text: `'\\w'` is `\w` to the regex, so a letter after ANY backslash is never taken for one of its own, and every `[` opens a class.
  let inClass = false;
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at]!;
    if (inClass) { inClass = char !== "]"; continue; }
    if (char === "[") { inClass = true; continue; }
    if (/[A-Za-z0-9]/u.test(char) && pattern[at - 1] !== "\\") return true;
  }
  return false;
}

/** An atom's sign: a search or comparison, maybe after one `not` (python) or `!` before a search (node, where `!` would bind to the left side of a comparison). */
function atomSign(words: readonly string[], scope: Scope): Sign | undefined {
  const negated = words[0] === (scope.language === "python" ? "not" : "!");
  const body = negated ? words.slice(1) : words;
  const search = searchSign(body, scope);
  const sign = search ?? (negated && scope.language === "node" ? undefined : comparisonSign(body, scope));
  if (sign === undefined || !negated) return sign;
  return sign === "both" ? "both" : sign === "positive" ? "negative" : "positive";
}

/**
 * Whether a condition can fail on what was read, given which way it passes. Passing when TRUE (`assert C`, `0 if C else 1`, `C ? 0 : 1`): atoms joined by `and`, none negative (each one is false on a file without its
 * literal). Passing when FALSE (`sys.exit(C)`, `1 if C else 0`): exactly one atom that is not positive, so it is true on such a file. Either way the condition reads the file as it is now (a check of the base text alone
 * says nothing of the change).
 */
function conditionOk(words: readonly string[], passesWhenTrue: boolean, scope: Scope): boolean {
  const join = scope.language === "python" ? "and" : "&&";
  const atoms: string[][] = [[]];
  for (const word of words) if (word === join) atoms.push([]); else atoms.at(-1)!.push(word);
  scope.used = new Set();
  const signs = atoms.map((atom) => atomSign(atom, scope));
  const readsFile = [...scope.used].some((source) => source.startsWith("file:"));
  scope.used = undefined;
  if (!readsFile || signs.some((sign) => sign === undefined)) return false;
  return passesWhenTrue ? signs.every((sign) => sign !== "negative") : signs.length === 1 && signs[0] !== "positive";
}

/** An exit status: `A if C else B` / `C ? A : B` with one of A, B zero and the other not, or (python) the condition itself, which exits 1 when true. */
function statusOk(words: readonly string[], scope: Scope): boolean {
  const python = scope.language === "python";
  const ifAt = words.indexOf(python ? "if" : "?");
  const elseAt = words.indexOf(python ? "else" : ":");
  if (ifAt < 0 && elseAt < 0) return python && conditionOk(words, false, scope);
  const [whenTrue, condition, whenFalse] = python ? [words.slice(0, ifAt), words.slice(ifAt + 1, elseAt), words.slice(elseAt + 1)] : [words.slice(ifAt + 1, elseAt), words.slice(0, ifAt), words.slice(elseAt + 1)];
  const [a, b] = [numberOf(whenTrue), numberOf(whenFalse)];
  if (ifAt < 0 || elseAt < ifAt || a === undefined || b === undefined || a < 0 || b < 0 || (a === 0) === (b === 0)) return false;
  return conditionOk(condition, a === 0, scope);
}

/** Names the script may not bind: every word the grammar reads by name. */
const RESERVED = new Set(["and", "not", "in", "if", "else", "assert", "with", "as", "print", "open", "Path", "exit", "sys", "os", "re", "subprocess", "pathlib", "const", "let", "var", "process", "require", "fs", "True", "False", "None"]);

/** `name = <side>` (node: `const`/`let`/`var` first): binds a new name, once, to what the side holds. */
function bindOk(words: readonly string[], scope: Scope): boolean {
  const start = scope.language === "node" && ["const", "let", "var"].includes(words[0]!) ? 1 : 0;
  const name = words[start] ?? "";
  if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(name) || RESERVED.has(name) || scope.names.has(name) || words[start + 1] !== "=") return false;
  const value = sideOf(words.slice(start + 2), scope);
  if (value === undefined) return false;
  scope.names.set(name, value);
  return true;
}

/** `print(a, b)`: each argument a side (python only). */
function printOk(words: readonly string[], scope: Scope): boolean {
  if (scope.language !== "python" || words[0] !== "print" || words[1] !== "(" || words.at(-1) !== ")") return false;
  const inner = words.slice(2, -1);
  if (inner.length === 0) return true;
  const parts: string[][] = [[]];
  for (const word of inner) if (word === ",") parts.push([]); else parts.at(-1)!.push(word);
  return parts.every((part) => sideOf(part, scope) !== undefined);
}

/** One statement, read in order; whether it is in the grammar, and whether it is a point where the script can fail. */
function statementOf(words: readonly string[], scope: Scope): { ok: boolean; failure: boolean } {
  const failure = failurePointOk(words, scope);
  if (failure !== undefined) return { ok: failure, failure };
  const opened = /^with (@R\d+) as ([A-Za-z][A-Za-z0-9_]*) :$/u.exec(words.join(" "));
  if (opened !== null && scope.language === "python") return { ok: bindOk([opened[2]!, "=", opened[1]!], scope), failure: false };
  return { ok: bindOk(words, scope) || printOk(words, scope) || seekOk(words, scope), failure: false };
}

/** For a statement that is a way the script ends (an exit, an exit code, an `assert`): whether it can fail on what was read. Undefined for any other statement. */
function failurePointOk(words: readonly string[], scope: Scope): boolean | undefined {
  const head = words[0];
  if (head === "@EXIT") return words[1] === "(" && words.at(-1) === ")" && statusOk(words.slice(2, -1), scope);
  if (head === "@EXITCODE") return scope.language === "node" && words[1] === "=" && words.includes("?") && statusOk(words.slice(2), scope);
  if (head !== "assert" || scope.language !== "python") return undefined;
  const message = words.length > 3 && words.at(-2) === "," && /^\$\d+$/u.test(words.at(-1)!);
  return conditionOk(words.slice(1, message ? -2 : undefined), true, scope);
}

/** `f.seek(-100, 2)` on a file the script opened (python): it moves where the next read starts, and reading less can only make a positive atom false. */
function seekOk(words: readonly string[], scope: Scope): boolean {
  if (scope.language !== "python" || !scope.names.has(words[0] ?? "") || words[1] !== "." || words[2] !== "seek" || words[3] !== "(" || words.at(-1) !== ")") return false;
  const numbers = words.slice(4, -1).join(" ").split(" , ").map((part) => numberOf(part.split(" ")));
  return numbers.length <= 2 && numbers.every((number) => number !== undefined);
}

/** The statements of a folded script as words, with a `with @R0 as name :` head split off as its own statement. */
const statementsOf = (text: string): string[][] => text.split(/ ?; ?/u).flatMap((statement) => statement.trim().split(/(?<=^with @R\d+ as [A-Za-z_]\w* :) /u)).map((statement) => statement.trim()).filter((statement) => statement.length > 0).map((statement) => statement.split(" "));

/** The judged form of an inline read check: the files it reads and whether it imports a module the repository could shadow, or undefined when it is not one. */
function inlineReadCheckOf(command: InlineCommand): { reads: string[]; shadowable: boolean } | undefined {
  const source = scriptOf(command);
  const tokens = source === undefined ? undefined : tokensOf(source.script, source.language);
  if (source === undefined || tokens === undefined) return undefined;
  const folded: Folded = { text: "", strings: [], reads: [], sources: [], pathImports: false };
  folded.text = tokens.map((token) => (token.kind === "str" ? `$${folded.strings.push(token.text) - 1}` : token.text)).join(" ");
  if (source.language === "python") foldPython(folded); else foldNode(folded);
  const scope: Scope = { language: source.language, strings: folded.strings, sources: folded.sources, names: new Map(), used: undefined };
  let failures = 0;
  for (const words of statementsOf(folded.text)) {
    const statement = statementOf(words, scope);
    if (!statement.ok) return undefined;
    if (statement.failure) failures += 1;
  }
  if (failures === 0 || !/(?:^| )@R\d+(?= |$)/u.test(folded.text)) return undefined;
  const isolated = source.options.some((option) => ISOLATING_PYTHON_OPTIONS.has(option));
  return { reads: [...new Set(folded.reads)], shadowable: folded.pathImports && !isolated };
}

/**
 * Whether a one-line script (`python3 -c`, `node -e`) is a read-only CHECK of a file's text, like `grep -q`: every statement is in the grammar (it reads files in the repository, may read the base version with a list-form
 * read-only `git` call, and calls nothing else), and every way it can end (an `assert`, an exit status) can fail on what it read. Ruby, perl and any other interpreter are not judged and never count.
 */
export function inlineScriptIsReadOnlyCheck(command: InlineCommand): boolean {
  return inlineReadCheckOf(command) !== undefined;
}

/** The files an inline read check reads (its `open('README.md')`, `readFileSync`, `Path(...).read_text()` and the paths of its `git show rev:path`). Empty for any command that is not one. */
export function inlineScriptReadPaths(command: InlineCommand): string[] {
  return inlineReadCheckOf(command)?.reads ?? [];
}

/**
 * Whether an inline read check imports a module python looks up on the import path (`subprocess`, `re`, `pathlib`) without `-I` or `-P`: a file of that name in the folder the check runs in would load instead. A
 * documents-only change adds no such file, so there it still proves text; in a change with code it may not.
 */
export function inlineScriptMayLoadRepositoryModule(command: InlineCommand): boolean {
  return inlineReadCheckOf(command)?.shadowable === true;
}
