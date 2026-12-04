// The task's base commit, named in a check. A plan cannot know the commit a task starts from, and a commit id typed into a check is a guess that fails correct work. Rovara fills the base in when it runs the
// check, so a check names it with a variable: `$ROVARA_BASE_SHA` (or `${ROVARA_BASE_SHA}`) in an argument is replaced by the base commit's 40-character id, and the same name is set in the check's environment, for a
// script that reads its variables. The base is the commit the repository the check runs in started from (the commit the task pinned: the merge-base with the target branch). Both the run on the unchanged code and
// the run on the finished change get it. Generic: nothing here names a project, a language or a program.

/** The variable a check reads to learn the base commit of the repository it runs in. */
export const CHECK_BASE_SHA_VARIABLE = "ROVARA_BASE_SHA";
/** The text a plan writes in an argument where the base commit goes. */
export const CHECK_BASE_SHA_PLACEHOLDER = `$${CHECK_BASE_SHA_VARIABLE}`;

const PLACEHOLDER = /\$(?:\{ROVARA_BASE_SHA\}|ROVARA_BASE_SHA(?![A-Za-z0-9_]))/gu;
/** A 40-character commit id typed out, as a word of its own (a longer run of letters or digits is not one). */
const SHA_LITERAL = /(?<![0-9A-Za-z])[0-9a-fA-F]{40}(?![0-9A-Za-z])/u;

/** Whether any argument names the base commit with the variable. */
export function checkUsesBaseSha(args: readonly string[]): boolean {
  return args.some((arg) => new RegExp(PLACEHOLDER.source, "u").test(arg));
}

/** Whether a piece of text holds a 40-character commit id typed out. */
export const hasShaLiteral = (text: string): boolean => SHA_LITERAL.test(text);

/**
 * The command as it runs once the base commit is known: the variable in each argument is replaced by the commit id, and the environment carries it as `ROVARA_BASE_SHA`. A command with no known base (`undefined` or not
 * a 40-character id) is returned as it is. Nothing else about the command changes, so its stored form (and every digest of it) stays the plan's own.
 */
export function withCheckBaseSha<T extends { args: readonly string[]; env?: Readonly<Record<string, string>> | undefined }>(command: T, baseSha: string | undefined): T {
  if (baseSha === undefined || !/^[0-9a-f]{40}$/u.test(baseSha)) return command;
  return { ...command, args: command.args.map((arg) => arg.replace(PLACEHOLDER, () => baseSha)), env: { ...(command.env ?? {}), [CHECK_BASE_SHA_VARIABLE]: baseSha } };
}
