// "Test the tests" on the Check step of How we work (owner design 2026-12-03): one line naming the project's setting. Its own file so the view builder gains no branch.
import { mutationCheckLine, mutationCheckOf, type CodeSettings } from "@agentx/contracts";

/** The line, marked as the project's when its saved code settings chose the value, and as Rovara's own default (Auto) until then. */
export function mutationCheckItem<T>(settings: Pick<CodeSettings, "revision" | "mutationCheck">, mark: { project: (text: string) => T; rovara: (text: string) => T }): T {
  const text = mutationCheckLine(mutationCheckOf(settings));
  return settings.revision > 0 && settings.mutationCheck !== undefined ? mark.project(text) : mark.rovara(text);
}
