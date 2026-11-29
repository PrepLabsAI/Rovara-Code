// W-BRANCH: the name of the branch a task's pull request is made from, in ONE place. `rovara/<short-name>-<6 hex>`: the short name is a slug of the task's already-redacted title, so a person reading the branch list sees what it
// is for; the hex is the first six characters of the publishing operation's id, so two branches of one title never collide (a non-force push to a taken name would fail). The pattern accepts BOTH shapes: the new one and
// `agentx/<uuid>`, which tasks that were already in flight when the new name started are stored with in `publication.headBranch` (a fact in the customer's repository, so it is read as it was written, never rewritten).
// RELEASE PROCEDURE: the broker emits the new name for every new publication and the worker's strict schema accepts it, so stop all running worker machines when this release reaches an environment (no old worker may receive a
// `rovara/` name). A broker rollback below this release breaks open `rovara/` pull requests (the older parsers refuse the name): their feedback, update and merge tracking stop.
import { createHash } from "node:crypto";
import { EVAL_WRAPPER_BRANCH_PREFIX } from "./plugins/code-host.js";

/** The longest short name: a branch name (GitHub's limit is 255 bytes) stays short enough to read in a list. */
export const WORKING_BRANCH_SLUG_MAX = 40;
/** The name's fallback when a title leaves nothing to say (an emoji, a language the slug cannot write). */
export const WORKING_BRANCH_FALLBACK_SLUG = "task";
/** Hex characters of the operation id kept in the name. */
export const WORKING_BRANCH_HEX = 6;

/**
 * Every working branch a pull request may be read with, in one pattern: `rovara/<short-name>-<6 hex>` (lower-case letters and digits in words joined by single hyphens, the short name at most `WORKING_BRANCH_SLUG_MAX`
 * characters, ending in the operation's six hex characters) or the legacy `agentx/<uuid>`. Anything else (`..`, `%2e`, a leading hyphen, an eval wrapper's `rovara/eval-wrapper-<12 hex>`) never matches.
 */
export const WORKING_BRANCH_PATTERN = /^(?:rovara\/(?=[a-z0-9-]{8,47}$)[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{6}|agentx\/[0-9a-fA-F-]{36})$/u;
/** Whether a stored branch is the shape tasks were given before W-BRANCH (`agentx/<uuid>`). */
export const isLegacyWorkingBranch = (branch: string): boolean => /^agentx\/[0-9a-fA-F-]{36}$/u.test(branch);

/** The short name of a title: lower-case ASCII words joined by hyphens, at most `WORKING_BRANCH_SLUG_MAX` characters, never empty. */
export function workingBranchSlug(title: string): string {
  const words = title.normalize("NFKD").replace(/[̀-ͯ]/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  const cut = words.slice(0, WORKING_BRANCH_SLUG_MAX).replace(/-+$/u, "");
  const slug = cut === "" ? WORKING_BRANCH_FALLBACK_SLUG : cut;
  // The eval wrapper's branches are `rovara/eval-wrapper-<12 hex>` and the port refuses a write to them from anywhere else: a title that says that is named like any other task.
  return `rovara/${slug}-`.startsWith(EVAL_WRAPPER_BRANCH_PREFIX) ? `${WORKING_BRANCH_FALLBACK_SLUG}-${slug}`.slice(0, WORKING_BRANCH_SLUG_MAX).replace(/-+$/u, "") : slug;
}

/** The first six hex characters of an operation id (a uuid); an id that is not hex gets the first six of its digest, so the name is always valid. */
function hexOf(operationId: string): string {
  const own = operationId.replaceAll("-", "").toLowerCase().slice(0, WORKING_BRANCH_HEX);
  return /^[0-9a-f]{6}$/u.test(own) ? own : createHash("sha256").update(operationId).digest("hex").slice(0, WORKING_BRANCH_HEX);
}

/** The branch a task's pull request is made from: `rovara/<short-name>-<6 hex>`. `title` is the task's stored, already-redacted title (never the raw instructions: the name is public in the customer's repository). */
export function workingBranchName(input: { title: string; operationId: string }): string {
  return `rovara/${workingBranchSlug(input.title)}-${hexOf(input.operationId)}`;
}
