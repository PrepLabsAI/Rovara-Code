// Which of the change's test files a check's command runs, from its own words (`check-test-files.ts` asks this only where the check's report names no file): the files, folders, modules, classes or functions it names, the whole suite, or not
// known. It never guesses: a command it cannot read, and a name that is in no changed file, are "not known". "Ran none of them" (`none`) is said only for a plain runner given other files by path. Pure.
import { isTestPath, testMatchesLink } from "@agentx/contracts";
import { argWordsOf, insideRepository, normalFolder, runsPartOfSuite, underFolder } from "./check-command.js";

/** What a command runs of some changed test files: those it names, none of them (it names other files, by path), the whole suite, or not known (a filter, a script, a word this code does not know). */
export type CommandRuns<File> = { runs: "files"; files: File[]; /** A shell line that runs something else beside: these are not all of them. */ more?: true } | { runs: "none" } | { runs: "suite" } | { runs: "unknown" };
interface Command { cwd: string; executable: string; args: readonly string[] }
interface RunFile { path: string; text?: string | undefined }
/** One command as read: its words (program first), the folders its paths may start from, and whether it is one plain command (no shell joiner, redirection or variable). */
interface ReadCommand { words: string[]; folders: string[]; plain: boolean }

/** A source file named by path. */
const FILE_WORD = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|scala|groovy|rb|php|cs|fs|vb|swift|exs?|dart|cc|cpp|cxx|c|clj|vue|svelte)$/u;
export const namesSourceFile = (path: string): boolean => FILE_WORD.test(path);
/** Runners whose arguments are the files and folders to run, so a bare `test` among them is the folder of that name (for `npm test`, `go test` or `make test` it is the subcommand). */
const DIRECT_RUNNER = /^(?:pytest|py\.test|unittest|vitest|jest|mocha|ava|rspec|phpunit|node|ruby)$/u;
/** The words of a plain run of a suite: programs, wrappers, subcommands, joiners, durations, everything under this folder. Any other word may select tests, so the command is then not known. */
const PLAIN_WORD = /^(?:env|corepack|npx|bunx|pnpx|uvx|uv|poetry|pipenv|bundle|tool|exec|dlx|run|run-script|npm|pnpm|yarn|bun|composer|node|python[\d.]*|ruby|php|artisan|rails|rake|go|cargo|nextest|dotnet|mvn|mvnw|mvnd|gradle\d*|gradlew|make|gmake|sh|bash|timeout|cd|test|check|verify|spec|pytest|py\.test|unittest|discover|jest|vitest|mocha|ava|tox|nox|rspec|phpunit|pest|ctest|&&|;|\.{1,3}|\d+[smhd]?)$/u;
/** Flags that take the next word as their value and select no test. */
const VALUE_FLAG = /^(?:--reporter|--outputFile|--junit-?xml|--config|-c|-lc|--tb|--cov|--cov-report|--rootdir|--console|--test-reporter|--test-reporter-destination|--test-concurrency|--test-timeout|--maxWorkers|--minWorkers|--pool|--environment|--timeout|--format|--out|-o|-n|-j|-W|-count|-timeout|--color|--durations)$/u;
/** Other flags and settings that run only part of a suite, or another project's, beside `FILTER_ARG`. */
const SELECTING_WORD = /^(?:(?:-c|--config|--lib|--bins?|--doc|--examples|--bench(?:es)?|-e|--testsuite|--group|--exclude-group|--tags?|--example|--pattern|--include|--dir|--root|--rootDir|--roots|--scope|-pl|--projects|-w|--workspace|-p|--package|-F|--testcase|--name|--features?)(?:=|$)|--(?:manifest-path|prefix|cwd|directory|file)=|-Dtest|-Dgroups|-DincludeTags|TESTS?=|TEST_\w+=)/u;
/** Flags whose value is what is NOT run. */
const LEFT_OUT_FLAG = /^--(?:ignore|ignore-glob|deselect|exclude|testPathIgnorePatterns)$/u;
/** Flags whose value is loaded before the tests (a setup file), never run as one. */
const LOADED_FLAG = /^(?:-r|--import|--require|--loader|--experimental-loader|--setupFiles|--setupFilesAfterEnv|--globalSetup)(?:=|$)/u;
const loadsFile = (words: readonly string[], at: number): boolean => LOADED_FLAG.test(words[at] ?? "") && (words[at]!.includes("=") || namesSourceFile(words[at + 1] ?? ""));
/** One command of a shell line that reads or checks files and runs no test (`npx eslint a.test.js`, `test -f a.test.js`, `git diff -- a.test.js`): a file it names is not one it ran. */
const READING_COMMAND = /^[\s(!]*(?:if\s+)?(?:(?:test|\[)\s+(?:!\s+)?-[a-z]\s|(?:(?:\w+=\S*|env|npx|bunx|pnpx|uvx|npm|pnpm|yarn|bun|uv|poetry|exec|dlx|run|--no-install|--yes|-y)\s+)*(?:\S*\/)?(?:eslint|prettier|biome|oxlint|tsc|lint|format|typecheck|ruff|black|flake8|mypy|pylint|git|cat|ls|grep|rg|find|echo|cp|mv|rm|touch|mkdir|diff|wc|head|tail|sed|stat|chmod)(?:\s|$))/u;
/** The language of the test files a runner runs, by the program a command starts. A project's `npm test` is read as JavaScript's: this is asked only where a doubted check runs the other language (`suiteLeavesOut`). */
const LANGUAGES: ReadonlyArray<readonly [runner: RegExp, files: RegExp]> = [
  [/^(?:pytest|py\.test|unittest|tox|nox)$/u, /\.py$/u], [/^go$/u, /\.go$/u], [/^(?:cargo|nextest)$/u, /\.rs$/u], [/^(?:mvn|mvnw|mvnd|gradle\d*|gradlew)$/u, /\.(?:java|kts?|scala|groovy)$/u],
  [/^(?:rspec|rake|rails)$/u, /\.rb$/u], [/^(?:phpunit|pest|artisan)$/u, /\.php$/u], [/^dotnet$/u, /\.(?:cs|fs|vb)$/u], [/^(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|node|jest|vitest|mocha|ava)$/u, /\.(?:[cm]?[jt]sx?|vue|svelte)$/u],
];
const JVM_SELECTOR = /^(?:--tests=?|-Dtest=)(.*)$/u;
/** Runners that run every file whose path holds the word given. */
const PATH_FILTER_RUNNER = /^(?:vitest|jest)$/u;
const baseOf = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

/**
 * The folders of the repository a path a command (or its report) gives may be under. A check's folder is `repo/<name>/...`, so it is exactly one; any other form does not say where the repository starts, so each end of it is one.
 */
export function foldersOf(cwd: string): string[] {
  const folder = normalFolder(cwd);
  if (/^repo\/[^/]+/u.test(folder)) return [insideRepository(folder)];
  const parts = folder === "" ? [] : folder.split("/");
  return ["", ...parts.map((_, at) => parts.slice(at).join("/"))];
}
export const joinedPath = (folder: string, path: string): string => (folder === "" ? path : path === "" ? folder : `${folder}/${path}`);

/** A path with `*`, `**` or `?` in it as a pattern of whole paths. */
const globOf = (path: string): RegExp => new RegExp(`^${path.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*\*\/|\*\*|\*|\?/gu, (mark) => (mark === "**/" ? "(?:.*/)?" : mark === "**" ? ".*" : mark === "*" ? "[^/]*" : "[^/]"))}$`, "u");

/** The words of a command. A shell wrapper's script is read as the command it runs, `cd <folder> && ...` in front of it as the folder that command runs in. */
function readCommand({ cwd, executable, args }: Command, readingToo = false): ReadCommand {
  // A command that only reads files is left out of its line (its joiners stay, so the line is no plain command).
  const running = (line: string): string => (readingToo ? line : line.split(/(&&|\|\||[;|\n])/u).map((part, at) => (at % 2 === 0 && READING_COMMAND.test(part) ? " " : part)).join(""));
  const unquoted = (words: string[]): string[] => words.map((word) => word.replace(/^["']+|["';]+$/gu, "")).filter((word) => word !== "");
  const script = /^(?:ba|z|da)?sh$/u.test(baseOf(executable)) && /^-[a-z]*c$/u.test(args[0] ?? "") ? args[1] : undefined;
  if (script === undefined) return { words: !readingToo && READING_COMMAND.test([baseOf(executable), ...args].join(" ")) ? [] : unquoted(argWordsOf([executable, ...args])), folders: foldersOf(cwd), plain: true };
  const moved = /^\s*cd\s+["']?([^\s"';&|$]+)["']?\s*&&\s*(.*)$/su.exec(script);
  const line = moved?.[2] ?? script;
  const folder = moved?.[1];
  return { words: unquoted(argWordsOf([running(line)])), folders: foldersOf(cwd).map((from) => (folder === undefined ? from : foldedPath(joinedPath(from, normalFolder(folder))))), plain: !/[;&|<>$`(){}\n]/u.test(line) };
}
/** A path with its `..` taken out. */
const foldedPath = (path: string): string => path.split("/").reduce<string[]>((parts, part) => (part === ".." ? parts.slice(0, -1) : part === "." || part === "" ? parts : [...parts, part]), []).join("/");

/** A command's word as the path it may be: with no test name or line after it (`::name`, `:12`), no `./` and no `/...`. */
const pathWord = (word: string): string => normalFolder(word.replace(/::.*$/u, "").replace(/:\d+$/u, "").replace(/(?:^|\/)\.{3}$/u, ""));

/** Whether a word names this file: the file, a folder it is in, or a pattern it matches; for a runner that takes a part of a path (`filters`: vitest, jest), any path with that word in it. */
function wordNames(word: string, folders: readonly string[], path: string, filters = false): boolean {
  const wanted = pathWord(word);
  if (wanted === "" || word.startsWith("-")) return false;
  if (filters && path.includes(wanted)) return true;
  return folders.some((folder) => { const full = foldedPath(joinedPath(folder, wanted)); return /[*?]/u.test(full) ? globOf(full).test(path) : underFolder(path, full); });
}

const hasRunner = (words: readonly string[], runner: RegExp): boolean => words.some((word) => runner.test(baseOf(word)));

/** The words of a command that may name what it runs: not the values of its reporting flags, and a word such as `test` only for a runner that takes folders. */
function namingWordsOf(words: readonly string[]): string[] {
  const direct = hasRunner(words, DIRECT_RUNNER);
  return words.slice(1).filter((word, at) => !word.startsWith("-") && !VALUE_FLAG.test(words[at]!) && !loadsFile(words, at) && !LEFT_OUT_FLAG.test(words[at]!) && pathWord(word) !== "" && !(PLAIN_WORD.test(word) && !(direct && word === "test")));
}

/** The Java or Kotlin classes a command selects (`--tests demo.CalcTest`, `-Dtest=CalcTest#adds`), as the class paths a report names; none for any other command. */
function jvmClassesOf(words: readonly string[]): string[] {
  const values = words.flatMap((word, at) => (word === "--tests" ? [words[at + 1] ?? ""] : [JVM_SELECTOR.exec(word)?.[1] ?? ""])).flatMap((value) => value.split(","));
  return values.map((value) => value.replace(/#.*$/u, "").replace(/\.[^.]*\*$/u, "")).filter((value) => /^[\w$.]+$/u.test(value)).flatMap((value) => [value, value.replace(/\.[^.]+$/u, "")]).map((value) => value.replaceAll(".", "/"));
}

/** Some of the files, or "not known" when none is: a name in no changed file says only that this code cannot place it. */
const someOf = <File>(files: File[]): CommandRuns<File> => (files.length > 0 ? { runs: "files", files } : { runs: "unknown" });

/** The files whose test paths a command gives (`node --test test/a.test.js`). A plain runner given paths that are no changed file ran existing files, so none of the change's; through a script of the project (`npm test -- x`) it may have run more. */
function namedFiles<File extends RunFile>(command: ReadCommand, files: readonly File[]): CommandRuns<File> | undefined {
  const paths = namingWordsOf(command.words).filter((word) => namesSourceFile(pathWord(word)) && isTestPath(pathWord(word)) && !/[*?]/u.test(word));
  if (paths.length === 0) return undefined;
  const named = files.filter((file) => paths.some((word) => wordNames(word, command.folders, file.path, hasRunner(command.words, PATH_FILTER_RUNNER))));
  return named.length === 0 && command.plain && hasRunner(command.words, DIRECT_RUNNER) ? { runs: "none" } : someOf(named);
}

/** `python -m unittest`: by path, by module (`tests.test_a.Case.test_x`), or by discovery (`discover -s tests -p "test_a*.py"`). */
function unittestRuns<File extends RunFile>({ words, folders }: ReadCommand, files: readonly File[]): CommandRuns<File> | undefined {
  const at = words.indexOf("unittest");
  if (at < 0) return undefined;
  const rest = words.slice(at + 1);
  const valueOf = (short: string, long: string): string | undefined => rest.map((word, index) => (word === short || word === long ? rest[index + 1] : word.startsWith(`${long}=`) ? word.slice(long.length + 1) : undefined)).find((value) => value !== undefined);
  if (rest[0] === "discover") {
    const start = valueOf("-s", "--start-directory") ?? (rest[1]?.startsWith("-") === false ? rest[1] : "");
    const pattern = globOf(valueOf("-p", "--pattern") ?? "test*.py");
    if (rest.includes("-k")) return { runs: "unknown" };
    return someOf(files.filter((file) => folders.some((folder) => underFolder(file.path, joinedPath(folder, normalFolder(start)))) && pattern.test(baseOf(file.path))));
  }
  const names = rest.filter((word) => !word.startsWith("-"));
  // Given files by path, it reads as any runner of files does (`namedFiles`).
  if (names.length === 0 || names.some((name) => name.endsWith(".py")) || rest.includes("-k")) return undefined;
  const pathsOf = (name: string): string[] => { const parts = name.split("."); return parts.map((_, index) => `${parts.slice(0, index + 1).join("/")}.py`); };
  return someOf(files.filter((file) => names.some((name) => folders.some((folder) => pathsOf(name).some((path) => joinedPath(folder, path) === file.path)))));
}

/** `cargo test --test x`: the integration test `tests/x.rs`. */
function cargoRuns<File extends RunFile>({ words, folders }: ReadCommand, files: readonly File[]): CommandRuns<File> | undefined {
  if (!hasRunner(words, /^cargo$/u)) return undefined;
  const targets = words.flatMap((word, at) => (word === "--test" ? [words[at + 1] ?? ""] : word.startsWith("--test=") ? [word.slice("--test=".length)] : []));
  if (targets.length === 0) return undefined;
  const paths = targets.flatMap((target) => [`tests/${target}.rs`, `tests/${target}/main.rs`]);
  return someOf(files.filter((file) => folders.some((folder) => paths.some((path) => joinedPath(folder, path) === file.path))));
}

/** `go test`: the files of the packages it gives (`./...`: every one; `./a/`: that folder's own), and with `-run A|B` those of them that define one of these functions. */
function goRuns<File extends RunFile>({ words, folders }: ReadCommand, files: readonly File[]): CommandRuns<File> | undefined {
  const at = words.findIndex((word, index) => word === "test" && baseOf(words[index - 1] ?? "") === "go");
  if (at < 0) return undefined;
  const rest = words.slice(at + 1);
  const packages = rest.filter((word) => /^\.{1,2}(?:\/|$)/u.test(word));
  const others = rest.filter((word, index) => !word.startsWith("-") && !packages.includes(word) && !VALUE_FLAG.test(rest[index - 1] ?? "") && rest[index - 1] !== "-run");
  if (others.length > 0) return { runs: "unknown" };
  const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const inPackage = (path: string): boolean => (packages.length === 0 ? ["."] : packages).some((name) => folders.some((folder) => { const full = joinedPath(folder, pathWord(name)); return /\.{3}$/u.test(name) ? underFolder(path, full) : folderOf(path) === full; }));
  const there = files.filter((file) => inPackage(file.path));
  const run = rest.map((word, index) => (word === "-run" ? rest[index + 1] ?? "" : /^-run=(.*)$/u.exec(word)?.[1])).find((value) => value !== undefined);
  if (run === undefined) return rest.some((word) => /^-(?:skip|tags)(?:=|$)/u.test(word)) ? { runs: "unknown" } : packages.some((name) => pathWord(name) === "" && name.endsWith("...")) ? { runs: "suite" } : someOf(there);
  const names = /^(\^?)\(?([\w|]+)\)?(\$?)$/u.exec(run);
  // `^A|B$` anchors each name on one side only.
  if (names === null || (/[\^$]/u.test(run) && run.includes("|") && !run.includes("("))) return { runs: "unknown" };
  const functions = new RegExp(`func ${names[1] === "" ? "\\w*" : ""}(?:${names[2]!})${names[3] === "" ? "\\w*" : ""}\\(`, "u");
  return someOf(there.filter((file) => functions.test(file.text ?? "")));
}

/** `--ignore=<path>` of pytest, the one thing that narrows an otherwise plain run: everything but those. */
function ignoring<File extends RunFile>({ words, folders, plain }: ReadCommand, files: readonly File[]): CommandRuns<File> | undefined {
  const ignored = words.flatMap((word, at) => (word === "--ignore" ? [words[at + 1] ?? ""] : word.startsWith("--ignore=") ? [word.slice("--ignore=".length)] : []));
  const rest = words.filter((word, at) => !/^--ignore(?:=|$)/u.test(word) && words[at - 1] !== "--ignore");
  if (ignored.length === 0 || !plain || !hasRunner(words, /^(?:pytest|py\.test)$/u) || selects(rest) || namingWordsOf(rest).length > 0) return undefined;
  return { runs: "files", files: files.filter((file) => folders.some((folder) => underFolder(file.path, folder)) && !ignored.some((word) => wordNames(word, folders, file.path))) };
}

const selects = (words: readonly string[]): boolean => runsPartOfSuite({ command: { args: words } }) || words.some((word, at) => SELECTING_WORD.test(word) || loadsFile(words, at));

function jvmRuns<File extends RunFile>({ words }: ReadCommand, files: readonly File[]): CommandRuns<File> | undefined {
  const classes = jvmClassesOf(words);
  return classes.length === 0 ? undefined : someOf(files.filter((file) => classes.some((name) => testMatchesLink(`${name}::x`, `${file.path}::x`))));
}

/** A run of the whole suite, or of the folders and patterns it names: each of them must hold some changed test file, or it selects something this code cannot read. */
function suiteRuns<File extends RunFile>({ words, folders, plain }: ReadCommand, isSuite: boolean, files: readonly File[]): CommandRuns<File> {
  if (!isSuite || !plain || words.length === 0 || selects(words)) return { runs: "unknown" };
  const naming = namingWordsOf(words);
  if (naming.length === 0) return { runs: "suite" };
  const filters = hasRunner(words, PATH_FILTER_RUNNER);
  const names = (word: string, file: File): boolean => wordNames(word, folders, file.path, filters);
  return naming.every((word) => files.some((file) => names(word, file))) ? { runs: "files", files: files.filter((file) => naming.some((word) => names(word, file))) } : { runs: "unknown" };
}

/** What a check's command runs of these changed test files (`CommandRuns`). `isSuite`: the command is a run of the project's tests (`isTestSuiteRun`). `readingToo`: a file a command only reads counts as named by it. */
export function commandRuns<File extends RunFile>(command: Command, isSuite: boolean, files: readonly File[], readingToo = false): CommandRuns<File> {
  const read = readCommand(command, readingToo);
  const run = unittestRuns(read, files) ?? namedFiles(read, files) ?? cargoRuns(read, files) ?? goRuns(read, files) ?? jvmRuns(read, files) ?? ignoring(read, files) ?? suiteRuns(read, isSuite, files);
  return run.runs === "files" && !read.plain ? { ...run, more: true } : run;
}

/** The test files of the language a command's own runner runs; undefined when its program does not say (a script, `make`). */
function languageOf(command: Command): RegExp | undefined {
  const { words } = readCommand(command);
  return LANGUAGES.find(([runner]) => hasRunner(words, runner))?.[1];
}

/** Whether a run of a whole suite cannot be taken to have run a file that a doubted run of another suite did: it is of the doubted one's language (`pytest -q`) and not of this one's (`npm test`). */
export function suiteLeavesOut(suite: Command, doubted: readonly Command[]): (path: string) => boolean {
  const own = languageOf(suite);
  const others = doubted.flatMap((command) => languageOf(command) ?? []);
  return (path) => own !== undefined && !own.test(path) && others.some((files) => files.test(path));
}

/** The names the runners of each language collect as test files; a helper beside them (`test/helpers/build.js`) has none of these. */
const TEST_FILE_NAME = /(?:[._-](?:test|spec)s?\.[^./]+|^test[_-][^/]*\.\w+|(?:Tests?|TestCase|Spec)\.(?:java|kts?|scala|groovy|php|cs|fs|vb|swift))$/u;
/** Text that declares a test that runs (not a skipped one), in the forms the languages use. */
const DECLARES_TEST = [
  /(?:^|[^\w.$])(?:test|it|specify|scenario)(?:\.(?!skip|todo)\w+)*\s*[(`"']/mu, /\b(?:def|func|fun|function)\s+(?:test|Test|Example|Fuzz)\w*/u, /#\[(?:\w+::)*test\b/u, /@(?:\w+\.)*(?:Test|ParameterizedTest|RepeatedTest)\b/u, /\[(?:Fact|Theory|Test|TestMethod|TestCase)\b/u,
];
/** The text without its comments: a test that is commented out is none. */
const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/^\s*(?:\/\/|#(?!\[)).*$/gmu, "");
export const declaresTest = (text: string | undefined): boolean => { const code = withoutComments(text ?? ""); return DECLARES_TEST.some((form) => form.test(code)); };
/** Whether a changed file is one of tests, and not a helper or a table beside them. */
const holdsTests = (file: RunFile): boolean => TEST_FILE_NAME.test(baseOf(file.path)) || declaresTest(file.text);

/** The selectors whose value `commandRuns` has itself found in a changed file (`cargo test --test x`, `go test -run A`, `--tests demo.CalcTest`): the words of the command without them. */
const withoutPlacedSelectors = (words: readonly string[]): string[] => words.filter((word, at) => !/^(?:--test|-run|--tests|-Dtest)(?:=|$)/u.test(word) && !(/^(?:-run|--tests)$/u.test(words[at - 1] ?? "") || (words[at - 1] === "--test" && hasRunner(words, /^cargo$/u))));

/** Whether every file, class or target a plain command names is one of these files, each by its own path or name: it then runs no test of any other. A folder, a pattern or a script of the project may run more. */
function namesOnly({ words, folders }: ReadCommand, files: readonly RunFile[]): boolean {
  const isOne = (path: string): boolean => folders.some((folder) => files.some((file) => file.path === foldedPath(joinedPath(folder, path))));
  if (hasRunner(words, /^cargo$/u)) {
    const targets = words.flatMap((word, at) => (word === "--test" ? [words[at + 1] ?? ""] : word.startsWith("--test=") ? [word.slice("--test=".length)] : []));
    return targets.length > 0 && targets.every((target) => isOne(`tests/${target}.rs`) || isOne(`tests/${target}/main.rs`));
  }
  const classes = words.flatMap((word, at) => (word === "--tests" ? [words[at + 1] ?? ""] : [JVM_SELECTOR.exec(word)?.[1] ?? ""])).flatMap((value) => value.split(",")).filter((value) => value !== "");
  if (classes.length > 0) return classes.every((value) => { const own = jvmClassesOf([`-Dtest=${value}`]); return !value.includes("*") && files.some((file) => own.some((name) => testMatchesLink(`${name}::x`, `${file.path}::x`))); });
  const named = namingWordsOf(words);
  return hasRunner(words, DIRECT_RUNNER) && named.length > 0 && named.every((word) => namesSourceFile(pathWord(word)) && isOne(pathWord(word)));
}

/**
 * Whether a check that passed at least one test (its runner's own summary says so) is KNOWN to have run one of these ADDED files: one plain command that names them and nothing else, and picks no test by name. A folder, a package or a
 * script of the project may have passed old tests alone. A file that declares no test is not one: `node --test` counts the file itself as a pass.
 */
export function filesSurelyRun<File extends RunFile>(command: Command, isSuite: boolean, files: readonly File[]): File[] {
  const run = commandRuns(command, isSuite, files);
  const read = readCommand(command);
  if (run.runs !== "files" || !read.plain || selects(withoutPlacedSelectors(read.words)) || !namesOnly(read, files.filter((file) => TEST_FILE_NAME.test(baseOf(file.path)) && declaresTest(file.text)))) return [];
  return run.files;
}

/**
 * Whether the tests a command was MEASURED to pass beyond those of the old code can be the change's own, `ran` being the changed files it runs: it picks no test by name, and either names only changed test files, or runs a changed file whose
 * added text declares a test. Where only a helper or a table was touched, more tests are more cases of old ones.
 */
export function moreCanBeOwn(command: Command, ran: readonly RunFile[]): boolean {
  const read = readCommand(command);
  const own = ran.filter(holdsTests);
  return !selects(withoutPlacedSelectors(read.words)) && ((read.plain && namesOnly(read, own)) || own.some((file) => declaresTest(file.text)));
}
