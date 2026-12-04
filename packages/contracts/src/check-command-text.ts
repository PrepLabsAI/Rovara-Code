// A check is a program and its arguments, which Rovara runs directly with no shell. People, the plan check and a coding agent read it as one line of text, and an agent often types that line into a shell. A line that
// joins the arguments with spaces loses where one argument ends (`python3 -c import os` looks like three arguments, and in a shell it is a syntax error), so every place that shows a check as text writes it this way:
// an argument made only of safe characters stays as it is and any other is put in single quotes, the form a shell reads back as exactly the same arguments.

/** The characters an argument may hold and need no quotes in a shell. A leading `=` is quoted: zsh expands `=word` to the path of the program `word`. */
const SAFE_ARGUMENT = /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/u;

/** One argument as a shell reads it back unchanged: as written when it is plain, otherwise in single quotes (a single quote inside becomes `'\''`). An empty argument is `''`. */
export function shellQuoteArgument(argument: string): string {
  return SAFE_ARGUMENT.test(argument) ? argument : `'${argument.replace(/'/gu, `'\\''`)}'`;
}

/** A check's program and arguments as one line a shell reads back as the same program and the same arguments. */
export function shellCommandText(command: { executable: string; args: readonly string[] }): string {
  return [command.executable, ...command.args].map(shellQuoteArgument).join(" ");
}

/**
 * A check's line for a Markdown code span, where a backtick cannot be written: every backtick of the program and its arguments is shown as `'`, and the line is quoted AFTER that, so the quotes stay balanced and the line
 * still reads back in a shell as one program and its arguments (a backtick turned into a quote after quoting would close the argument early). Only the characters that cannot be shown differ from `shellCommandText`.
 */
export function shellCommandCodeSpanText(command: { executable: string; args: readonly string[] }): string {
  const shown = (text: string): string => text.replaceAll("`", "'");
  return shellCommandText({ executable: shown(command.executable), args: command.args.map(shown) });
}
