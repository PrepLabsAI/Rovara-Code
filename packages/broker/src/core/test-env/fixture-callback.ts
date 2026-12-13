// The worker's `fixture-set` callback: at the start of a phase that serves a fake, the worker asks for a fresh read address of ONE fixture set. Fail closed, in this order:
//   - the body is exactly `{ digest }` (`FixtureSetCallbackRequestSchema`): the organisation, the project and the task come from the OPERATION the capability belongs to, never from the body;
//   - the digest must be one the operation's own dispatched plan names (`fixtureDigestsOfPlan`, and a preparation's `testServices`): a worker cannot ask for a set its plan did not pin;
//   - the store answers for THIS organisation and THIS project only, and hands out only an APPROVED set whose stored bytes still hash to the digest and still pass the scan (`FixtureStore.deliver`).
// Every refusal (a set not in the plan, another organisation's, a pending, rejected or withdrawn one, a digest nobody holds, a store that cannot answer) is the same fixed "not available" answer, so the callback is not a
// way to learn what another company has stored. The link is for 5 minutes at most (the object store's own limit) and is never kept or logged.
import { FixtureSetCallbackRequestSchema, agentXError, type FixtureSetCallbackReply, type OrgId } from "@agentx/contracts";
import { fixtureDigestsOfPlan } from "./fixture-lookup.js";
import { FIXTURE_PRESIGN_MAX_SECONDS } from "./fixture-store-aws.js";
import type { FixtureStore } from "./fixture-store.js";

export const FIXTURE_SET_ACTION = "fixture-set" as const;
export const FIXTURE_SET_NOT_AVAILABLE = "that fixture set is not available to this run";

export interface FixtureCallbackDeps {
  /** The install's fixture store. Absent: the action is not served at all. */
  fixtures: Pick<FixtureStore, "deliver">;
  now: () => number;
}

/** The dispatch payload parts that can name fakes: a task's plan (`testEnvironment`) and a preparation's `testServices`. */
export function fixtureDigestsOfDispatch(payload: unknown): string[] {
  const record = typeof payload === "object" && payload !== null ? payload as Record<string, unknown> : {};
  const plan = record["testEnvironment"] as { dependencies?: unknown } | undefined;
  const services = record["testServices"] as { dependencies?: unknown } | undefined;
  const asPlan = (value: { dependencies?: unknown } | undefined) => ({ dependencies: Array.isArray(value?.dependencies) ? value.dependencies as never[] : undefined });
  return [...new Set([...fixtureDigestsOfPlan(asPlan(plan)), ...fixtureDigestsOfPlan(asPlan(services))])];
}

export async function handleFixtureSetCallback(deps: FixtureCallbackDeps, scope: { orgId: OrgId; project: string }, dispatchPayload: unknown, body: unknown): Promise<FixtureSetCallbackReply> {
  const parsed = FixtureSetCallbackRequestSchema.safeParse(body);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "the fixture set request names a digest and nothing else");
  const digest = parsed.data.digest;
  if (!fixtureDigestsOfDispatch(dispatchPayload).includes(digest)) throw agentXError("NOT_FOUND", FIXTURE_SET_NOT_AVAILABLE);
  let answer: Awaited<ReturnType<FixtureStore["deliver"]>>;
  try { answer = await deps.fixtures.deliver(scope.orgId, scope.project, digest); } catch { throw agentXError("NOT_FOUND", FIXTURE_SET_NOT_AVAILABLE); }
  if (!answer.ok || answer.digest !== digest || !/^https:\/\/\S+$/u.test(answer.url)) throw agentXError("NOT_FOUND", FIXTURE_SET_NOT_AVAILABLE);
  const ends = Math.min(Date.parse(answer.expiresAt), deps.now() + FIXTURE_PRESIGN_MAX_SECONDS * 1000);
  return { digest, url: answer.url, expiresAt: new Date(ends).toISOString() };
}
