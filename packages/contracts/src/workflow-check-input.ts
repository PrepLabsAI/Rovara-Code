import { z } from "zod";
import { shellQuoteArgument } from "./check-command-text.js";
import { RelativeWorkspacePathSchema } from "./project.js";
import { redactText } from "./redaction.js";

/**
 * A check as a model proposes it: a coding plan's `agentx-checks` entry, or a corrected check a PR feedback reviewer
 * proposes beside its fix. Both follow the same rules, so this module holds them once.
 */

export const WORKFLOW_PROPOSED_CHECK_DEFAULT_TIMEOUT_SECONDS = 600;
const BARE_EXECUTABLE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const RELATIVE_EXECUTABLE = /^\.\/[A-Za-z0-9._+/-]{1,254}$/;

/** True when the text holds a character below U+0020 (line breaks and tabs included) or U+007F. */
export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Beta 1211: true when the text holds a character a person cannot see: a format character (zero-width space, joiner and non-joiner, direction marks and overrides, the tag block, a soft hyphen, a byte-order mark) or a line or
 * paragraph separator. In a check a planner writes, such a character makes the check look for text no file holds (or holds only by the same trick), while the plan shows the same words as a check that works: it is refused, so
 * the planner writes the check again in plain text.
 */
export function hasHiddenCharacter(value: string): boolean {
  return HIDDEN_CHARACTER.test(value);
}

/**
 * Every character a person cannot see, the one list `hasHiddenCharacter` and the plan's check block both read: format and control characters, line and paragraph separators, variation selectors, the Hangul and Braille
 * blanks (U+3164, U+2800, U+115F, U+1160, U+FFA0) and the tag block (U+E0000 to U+E007F). Review 1211: the format characters alone let a blank that renders as nothing through.
 */
export const HIDDEN_CHARACTER_CLASS = "\\p{Cf}\\p{Cc}\\p{Zl}\\p{Zp}\\u{FE00}-\\u{FE0F}\\u{3164}\\u{2800}\\u{115F}\\u{1160}\\u{FFA0}\\u{E0000}-\\u{E007F}";
const HIDDEN_CHARACTER = new RegExp(`[${HIDDEN_CHARACTER_CLASS}]`, "u");

const HIDDEN_CHARACTERS = new RegExp(`[${HIDDEN_CHARACTER_CLASS}]`, "gu");
/** The text without any invisible character: for a NAME shown to a person (a CI step's name, a check's label), which is cleaned rather than refused; a plan being accepted refuses them (`proposedCheckProblem`). */
export function withoutHiddenCharacters(value: string): string {
  return value.replace(HIDDEN_CHARACTERS, "");
}

/** The refusal of a check's arguments when one holds a line break or a control character, or its label or an argument a character no one can see; undefined when none does. */
function argumentTextProblem(label: string, args: readonly string[]): string | undefined {
  if (args.some(hasControlCharacter)) return "its arguments may not contain line breaks or control characters";
  return [label, ...args].some(hasHiddenCharacter) ? "its label and arguments may not contain invisible characters (zero-width characters, direction marks); write them as plain text" : undefined;
}

/** A plain program name, or a `./` path inside the repository. */
export function proposedCheckExecutableAllowed(value: string): boolean {
  return BARE_EXECUTABLE.test(value) || (RELATIVE_EXECUTABLE.test(value) && RelativeWorkspacePathSchema.safeParse(value.slice(2)).success);
}

const ExecutableSchema = z.string().refine(proposedCheckExecutableAllowed);
const PlainText = (schema: z.ZodString) => schema.refine((value) => !hasControlCharacter(value) && !hasHiddenCharacter(value));

export const WorkflowProposedCheckInputSchema = z.object({
  label: PlainText(z.string().trim().min(1).max(80)),
  cwd: RelativeWorkspacePathSchema,
  executable: ExecutableSchema,
  args: z.array(PlainText(z.string().max(1_024))).max(32),
  timeoutSeconds: z.number().int().min(1).max(1_800).optional(),
}).strict();
export type WorkflowProposedCheckInput = z.infer<typeof WorkflowProposedCheckInputSchema>;

/** A planner's own prediction of how a proposed check does on the unchanged code: "fail" means the check tests new behaviour. */
export const WorkflowCheckExpectOnBaseSchema = z.enum(["pass", "fail"]);
export type WorkflowCheckExpectOnBase = z.infer<typeof WorkflowCheckExpectOnBaseSchema>;

/**
 * Built-in check kinds with fixed meanings, so a plan never needs a hand-written `grep` to test that a file holds, or
 * lacks, a piece of text. The planner names the kind, the file and the literal text; AgentX writes the command (below),
 * so the exit code can only mean what the kind says: `file-contains` passes when the text is in the file;
 * `file-not-contains` passes only when the file is readable and the text is not in it; `file-ends-with` passes only when the file's LAST line is exactly the text (a missing file fails all three).
 * Rovara's own command, never a model-written script: a requirement about a file's text is proved by reading it (a document that "ends with this line", "holds" or "lacks" some text), and only these commands are shown to read nothing else.
 */
export const WORKFLOW_BUILTIN_CHECK_KINDS = ["file-contains", "file-not-contains", "file-ends-with"] as const;
export type WorkflowBuiltinCheckKind = (typeof WORKFLOW_BUILTIN_CHECK_KINDS)[number];
/** What a built-in file check says of its file, as words after "the file": `src/a.ts contains "x"`, `README.md ends with "x"`. */
export const WORKFLOW_BUILTIN_CHECK_VERBS: Record<WorkflowBuiltinCheckKind, string> = { "file-contains": "contains", "file-not-contains": "does not contain", "file-ends-with": "ends with" };
/** The longest literal text a built-in file check looks for. */
export const WORKFLOW_BUILTIN_CHECK_TEXT_MAX = 300;

/**
 * The fixed script of each built-in kind: `$1` is the literal text, `$2` the file (relative to the check's folder).
 * `file-contains` is exact. In a JavaScript, TypeScript or Python source file a quoted text is checked with a double quote and a single quote read as the same character, on both sides (`QUOTE_FREE_FILE_CONTAINS`): a
 * planner and a coder differ on quote style there (`import { x } from '../src'` against `"../src"`), never on meaning, and a check that fails only for that would block correct work (beta 2026-12-06). Everywhere else a quote
 * can change the meaning (JSON, shell, SQL, YAML, a document's prose), so the check stays exact. `file-not-contains` is always exact.
 */
/**
 * The start of every built-in script: stops (exit 1) when any folder above the file is a symbolic link. Each parent of `$2` is cut off the end in turn (`a/b/c.md` tests `a/b`, then `a`) and tested with `-L`; the file itself is tested
 * by each script. POSIX sh only (parameter trimming and `[`), so it runs the same in sh, dash and bash. The folder the check runs in is the repository's own and is not tested.
 */
const NO_LINK_ABOVE = 'p="$2"; while [ "$p" != "${p%/*}" ]; do p="${p%/*}"; test ! -L "$p" || exit 1; done; ';

const BUILTIN_SCRIPTS: Record<WorkflowBuiltinCheckKind, string> = {
  // A symbolic link may point outside the repository, so no kind follows one (the check fails): not the file, and not a folder above it (`NO_LINK_ABOVE`).
  "file-contains": `${NO_LINK_ABOVE}test ! -L "$2" && grep -qF -e "$1" -- "$2"`,
  // grep exits 1 for "no match" and 2 for a trouble (such as a missing file); only "no match" passes.
  "file-not-contains": `${NO_LINK_ABOVE}test ! -L "$2" && { grep -qF -e "$1" -- "$2"; test "$?" -eq 1; }`,
  // The last line of a plain readable file is exactly the text: one carriage return at its end (a Windows line ending) is the line's ending, any other carriage return is part of the line, and a last line holding a NUL byte
  // fails (the shell would drop it and read "Hel<NUL>lo" as "Hello"). A last line that is blank (a file ending in an empty line) is not the text. No symbolic link is followed.
  "file-ends-with": `${NO_LINK_ABOVE}test -f "$2" && test -r "$2" && test ! -L "$2" && [ "$(tail -n 1 -- "$2" | wc -c)" -eq "$(tail -n 1 -- "$2" | tr -d '\\000' | wc -c)" ] && l="$(tail -n 1 -- "$2")" && r="$(printf '\\r')" && [ "\${l%"$r"}" = "$1" ]`,
};

/** The `file-contains` script that reads both quote characters as one (see above). A file that is not a plain readable file fails it; no symbolic link is followed. */
const QUOTE_FREE_FILE_CONTAINS = `${NO_LINK_ABOVE}test -f "$2" && test -r "$2" && test ! -L "$2" && tr '"' "'" < "$2" | grep -qF -e "$(printf %s "$1" | tr '"' "'")"`;

/** The source files in which a quote's style is never its meaning. */
const QUOTE_STYLE_FILE = /\.(?:[cm]?[jt]sx?|py)$/u;

const SECRET_FILE_NAME = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_.*|.*\.pem|.*\.key)$/u;
/**
 * True when a built-in file check may not read the path: anything in a `.git` folder, a dotenv file, a key or a token
 * file. A check that says "this file holds, or lacks, this text" would leak one bit about it, and a file check has no
 * reason to read them.
 */
export function builtinCheckPathRefused(path: string): boolean {
  const segments = path.split("/");
  return segments.some((segment) => segment === ".git" || segment === ".ssh" || segment === ".aws") || SECRET_FILE_NAME.test(segments.at(-1) ?? "");
}

/** The file a built-in check may read: relative (no leading slash, no `..`, no empty segment), on one line, and not one `builtinCheckPathRefused` names. */
export const WorkflowBuiltinCheckPathSchema = PlainText(RelativeWorkspacePathSchema).refine((value) => !builtinCheckPathRefused(value));
/** The literal text a built-in check looks for: one to 300 characters on one line. */
export const WorkflowBuiltinCheckTextSchema = PlainText(z.string().min(1).max(WORKFLOW_BUILTIN_CHECK_TEXT_MAX));

/** A built-in check as the planner writes it in a plan's `checks` member: the kind, a file in its folder and the exact text. */
export const WorkflowBuiltinCheckInputSchema = z.object({
  label: PlainText(z.string().trim().min(1).max(80)),
  kind: z.enum(WORKFLOW_BUILTIN_CHECK_KINDS),
  cwd: RelativeWorkspacePathSchema,
  path: WorkflowBuiltinCheckPathSchema,
  text: WorkflowBuiltinCheckTextSchema,
  timeoutSeconds: z.number().int().min(1).max(1_800).optional(),
}).strict();
export type WorkflowBuiltinCheckInput = z.infer<typeof WorkflowBuiltinCheckInputSchema>;

/** The command a built-in check runs. */
export function builtinFileCheckCommand(input: Pick<WorkflowBuiltinCheckInput, "kind" | "cwd" | "path" | "text">): { cwd: string; executable: string; args: string[] } {
  const loose = input.kind === "file-contains" && /["']/u.test(input.text) && QUOTE_STYLE_FILE.test(input.path);
  return { cwd: input.cwd, executable: "sh", args: ["-c", loose ? QUOTE_FREE_FILE_CONTAINS : BUILTIN_SCRIPTS[input.kind], "sh", input.text, input.path] };
}

/**
 * What a stored command is when it has the SHAPE of a built-in check, whatever its text and file are: `sh -c <the exact script of a kind> sh <text> <file>`. A model can write that shape too, so this alone proves nothing:
 * `builtinFileCheckOf` also holds the arguments to the rules of the planner's own built-in check.
 */
export function builtinFileCheckShapeOf(command: { executable: string; args: readonly string[] }): { kind: WorkflowBuiltinCheckKind; text: string; path: string } | undefined {
  const [flag, script, name, text, path, ...rest] = command.args;
  if (command.executable !== "sh" || flag !== "-c" || name !== "sh" || text === undefined || path === undefined || rest.length > 0) return undefined;
  const kind = script === QUOTE_FREE_FILE_CONTAINS ? "file-contains" : WORKFLOW_BUILTIN_CHECK_KINDS.find((candidate) => BUILTIN_SCRIPTS[candidate] === script);
  return kind === undefined ? undefined : { kind, text, path };
}

/**
 * What a stored command is when AgentX wrote it for a built-in check; undefined for any other command. The command must have the shape AND its file and text must pass the SAME rules as the structured built-in check
 * (`WorkflowBuiltinCheckPathSchema`, `WorkflowBuiltinCheckTextSchema`): a model-written `sh -c <the script> sh "" /etc/hosts` is a plain command, never a file check (an empty text would make `file-contains` always pass; an
 * absolute path, `..`, a secret file or a control character would read what a file check may not).
 */
export function builtinFileCheckOf(command: { executable: string; args: readonly string[] }): { kind: WorkflowBuiltinCheckKind; text: string; path: string } | undefined {
  const shaped = builtinFileCheckShapeOf(command);
  return shaped !== undefined && WorkflowBuiltinCheckPathSchema.safeParse(shaped.path).success && WorkflowBuiltinCheckTextSchema.safeParse(shaped.text).success ? shaped : undefined;
}

const DisplayBuiltinCheckPathSchema = RelativeWorkspacePathSchema.refine((value) => !hasControlCharacter(value) && !builtinCheckPathRefused(value));
const DisplayBuiltinCheckTextSchema = z.string().min(1).max(WORKFLOW_BUILTIN_CHECK_TEXT_MAX).refine((value) => !hasControlCharacter(value));

/**
 * The same reading as `builtinFileCheckOf` for the one job of NAMING a check: a text or file holding an invisible character is still a built-in file check, so its plain name can drop the character
 * (`plainCheckLabel`). Only a plan being accepted refuses the character (`builtinFileCheckOf`, the structured schema, `proposedCheckProblem`); showing a name never refuses it.
 */
export function builtinFileCheckForDisplayOf(command: { executable: string; args: readonly string[] }): { kind: WorkflowBuiltinCheckKind; text: string; path: string } | undefined {
  const shaped = builtinFileCheckShapeOf(command);
  return shaped !== undefined && DisplayBuiltinCheckPathSchema.safeParse(shaped.path).success && DisplayBuiltinCheckTextSchema.safeParse(shaped.text).success ? shaped : undefined;
}

const CHECK_FIELDS = new Set(["label", "cwd", "executable", "args", "timeoutSeconds"]);

/**
 * What is wrong with one proposed check, in plain words (never echoing its text), or undefined when it follows every
 * rule. With `repositoryPaths`, it must also run in one of those repositories or a folder inside one.
 */
export function proposedCheckProblem(value: unknown, repositoryPaths?: readonly string[]): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !CHECK_FIELDS.has(key))) {
    return "it must have only label, cwd, executable, args and timeoutSeconds";
  }
  const { label, cwd, executable, args, timeoutSeconds } = value as Record<string, unknown>;
  if (typeof label !== "string" || label.trim().length === 0 || label.trim().length > 80 || hasControlCharacter(label.trim())) {
    return "its label must be 1 to 80 characters on one line";
  }
  if (typeof executable !== "string" || !proposedCheckExecutableAllowed(executable)) {
    return "its program must be a plain program name or a ./ path inside the repository";
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return "its arguments must be a list of text";
  const textProblem = argumentTextProblem(label, args as string[]);
  if (textProblem !== undefined) return textProblem;
  if (args.length > 32 || (args as string[]).some((arg) => arg.length > 1_024)) return "it may have at most 32 arguments of at most 1,024 characters each";
  if (timeoutSeconds !== undefined && (typeof timeoutSeconds !== "number" || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 1_800)) {
    return "its timeout must be a whole number of seconds from 1 to 1800";
  }
  const insideRepository = typeof cwd === "string" && RelativeWorkspacePathSchema.safeParse(cwd).success
    && (repositoryPaths === undefined || repositoryPaths.some((path) => cwd === path || cwd.startsWith(`${path}/`)));
  if (!insideRepository) return "it must run in one of the task's repositories";
  return WorkflowProposedCheckInputSchema.safeParse(value).success ? undefined : "it must have only label, cwd, executable, args and timeoutSeconds";
}

/**
 * A check's command as the owner reads it before approving it: the program, then each argument (in single quotes when it holds
 * anything but plain characters, as `shellCommandText` writes it, so the text is the line that runs). Past `max` characters only the arguments are cut, ending in "…": the program always shows.
 */
export function workflowCheckCommandText(command: { executable: string; args: readonly string[] }, max = 160): string {
  const args = command.args.map(shellQuoteArgument).join(" ");
  const full = args.length === 0 ? command.executable : `${command.executable} ${args}`;
  if (full.length <= max) return full;
  const room = Math.max(0, max - command.executable.length - 2);
  return `${command.executable} ${args.slice(0, room).trimEnd()}…`;
}

/** The longest command (program and arguments joined by spaces) a corrected check from PR feedback may have. */
export const WORKFLOW_FEEDBACK_CHECK_COMMAND_MAX = 300;
const PLAIN_TEXT = /^[\x20-\x7e]*$/;
const PLAIN_FOLDER = /^[A-Za-z0-9._/+-]+$/;
/** The longest folder a corrected check from PR feedback may run in. */
export const WORKFLOW_FEEDBACK_CHECK_FOLDER_MAX = 120;

/**
 * What is wrong with a corrected check a PR feedback reviewer proposes, or undefined. Besides the coding plan's rules,
 * it must be short and plain so the owner reads exactly what runs before approving it: the label, folder, program and
 * arguments only printable ASCII, the whole command at most 300 characters, and no argument with ` or $(.
 */
export function feedbackReplacementCheckProblem(value: unknown, repositoryPaths?: readonly string[]): string | undefined {
  const planProblem = proposedCheckProblem(value, repositoryPaths);
  if (planProblem !== undefined) return planProblem;
  const parsed = WorkflowProposedCheckInputSchema.safeParse(value);
  if (!parsed.success) return "it must have only label, cwd, executable, args and timeoutSeconds";
  const { label, cwd, executable, args } = parsed.data;
  const command = [executable, ...args].join(" ");
  // The label as given: the schema trims it, and a hidden character at either end must be refused too.
  const rawLabel = (value as { label: string }).label;
  const plainCode = (text: string) => PLAIN_TEXT.test(text) && !text.includes("`") && !text.includes("$(");
  if (!plainCode(cwd) || cwd.length > WORKFLOW_FEEDBACK_CHECK_FOLDER_MAX) return "keep its folder to at most 120 plain characters without ` or $(";
  // The folder as given: the schema trims it, and a space at either end (or inside) would run elsewhere than the card reads.
  if (!PLAIN_FOLDER.test((value as { cwd: string }).cwd)) return "keep its folder to letters, digits and . _ / + - only, with no spaces";
  if ([rawLabel, label, executable].some((text) => !PLAIN_TEXT.test(text)) || !args.every(plainCode) || command.length > WORKFLOW_FEEDBACK_CHECK_COMMAND_MAX) {
    return "keep the command to at most 300 plain characters without ` or $(";
  }
  // A card shows model text redacted; a check whose text redaction would change could not be shown as it runs.
  if ([label, cwd, workflowCheckCommandText({ executable, args }, Number.POSITIVE_INFINITY)].some((text) => redactText(text) !== text)) {
    return "the command looks like it contains a secret; checks must not include secrets";
  }
  return undefined;
}
