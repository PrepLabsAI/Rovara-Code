/**
 * The file operands of an awk command line: what follows the program text (the first operand, unless `-f` names a program file, which then counts as a file too), minus `name=value`
 * assignments and stdin `-`. As for grep, a file the change will create is not on the unchanged code and makes the check fail there, where awk itself would exit 2 (broken).
 */
export function awkFileOperands(args: readonly string[]): string[] {
  const files: string[] = [];
  let programSeen = false;
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const option = optionsEnded ? undefined : optionOf(arg);
    if (option === "end") optionsEnded = true;
    else if (option === "program-file") { programSeen = true; index += 1; if (args[index] !== undefined) files.push(args[index]!); }
    else if (option === "value") index += 1;
    else if (option === undefined && !programSeen) programSeen = true;
    else if (option === undefined && isFileOperand(arg)) files.push(arg);
  }
  return files;
}

/** What an awk argument is before the operands: `--`, the program-file option, an option with a value, any other option, or not an option at all. */
function optionOf(arg: string): "end" | "program-file" | "value" | "flag" | undefined {
  if (arg === "--") return "end";
  if (arg === "-f" || arg === "--file") return "program-file";
  if (arg === "-v" || arg === "-F" || arg === "--assign" || arg === "--field-separator") return "value";
  return arg.startsWith("-") && arg !== "-" ? "flag" : undefined;
}

const isFileOperand = (arg: string): boolean => arg !== "-" && !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg);

/**
 * Whether awk's own error message is in its error output (`awk: ...`, `mawk: ...`, `gawk: ...` at the start of a line): a program it cannot parse, a runtime fatal. The program's own
 * output does not start that way unless the planner writes it to look so, which can only make its own check read as broken.
 */
export const awkWroteDiagnostic = (stderr: string): boolean => /^(?:g|m)?awk: /mu.test(stderr);
