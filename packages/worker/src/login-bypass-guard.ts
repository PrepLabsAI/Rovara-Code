// N4 / R3-6 (zero-setup browser proof): the worker's half of "a login bypass never lands in a customer's pull request". Before a commit is pushed (a publication, or a fix, conflict or base-merge round onto a pull request that
// already exists), it is read for ADDED lines that skip sign-in outside the tests (contracts/src/login-bypass.ts: an environment flag that skips authentication, a dev or test sign-in route, an import of a session-signing function, a file
// named like Rovara's own test sign-in helpers), from Git itself and never from a report, with the repository's own test-path rule (verification/test-paths.ts). Fails closed with the fixed words, before any credential or push.
// Only additions are judged: what the base already holds is not the task's. The broker sends such a change back to coding once before it ever gets here (core/build-step/login-bypass-gate.ts); this is the check nothing can go around.
import { LOGIN_BYPASS_WORDS, LoginBypassUnreadableError, agentXError, loginBypassesAdded, type LoginBypassFinding } from "@agentx/contracts";
import { isTestPath } from "./verification/test-paths.js";

type Git = (args: string[]) => Promise<string>;

/** What a push is stopped with: the fixed words, and the first file in Git's order (a path is data, shown after the words). */
export function loginBypassRefusal(finding: LoginBypassFinding): string {
  return `${LOGIN_BYPASS_WORDS} (${finding.path.replace(/[\p{Cc}\p{Cf}]+/gu, " ").slice(0, 200)})`;
}

/**
 * Throws (CONFIG_INVALID, the fixed words naming the first file) when `commit` adds a way to skip sign-in outside the tests. `base` is where a publication's change started; without it the commit's parents are the base (a push
 * onto an existing pull request flags only what the commit adds against every parent). A change that cannot be read fails closed.
 */
export async function assertNoLoginBypass(git: Git, commit: string, base?: string): Promise<void> {
  let found: LoginBypassFinding[];
  try { found = await loginBypassesAdded(git, commit, isTestPath, base); } catch (error) {
    throw agentXError("CONFIG_INVALID", error instanceof LoginBypassUnreadableError ? error.message : new LoginBypassUnreadableError().message);
  }
  if (found.length > 0) throw agentXError("CONFIG_INVALID", loginBypassRefusal(found[0]!));
}
