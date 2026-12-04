// "Test the tests" in the Start quote (owner design 2026-12-03): whether the project's setting puts the check's extra builder turn into a quote's "up to". Its own file so the quote builders gain no branch.
import type { MutationCheckSetting } from "@agentx/contracts";

/**
 * `{ mutationCheck: true }` when the project's setting is Auto or Always, else nothing. No reader: nothing (an install with no code settings quotes as it always did). A setting that cannot be read counts as Auto, the
 * default, so a quote is never lower than the run may cost.
 */
export async function mutationQuoteExtra(read: ((project: string) => Promise<MutationCheckSetting | undefined>) | undefined, project: string): Promise<{ mutationCheck?: true }> {
  if (read === undefined) return {};
  try { return (await read(project) ?? "auto") === "off" ? {} : { mutationCheck: true }; } catch { return { mutationCheck: true }; }
}
