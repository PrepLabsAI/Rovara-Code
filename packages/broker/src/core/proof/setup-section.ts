// The "Test setup" drawer's first lines: what the task's own preparation could not do with the project's setup (W-PREP), then the one line about a setup re-check (L4-U5). Each is made inert, like every line a task writes into a
// pull request description.
import { inertLine } from "./inert-text.js";

export const setupSectionLines = (context: { prepareLines?: readonly string[] | undefined; setupLine?: string | undefined }): string[] => [
  ...(context.prepareLines ?? []).map((line) => `- ${inertLine(line, 300)}`),
  ...(context.setupLine === undefined ? [] : [`- ${inertLine(context.setupLine, 300)}`]),
];
