// Test services : which fixture sets a task's plan may name. A fake in the approved environment is pinned to the DIGEST of a fixture set; the plan may carry it only while that set is approved for THIS
// organisation AND THIS project (the store answers for the organisation and the project the caller passes, which are the task's, never ones a request named; H1: a set belongs to one project). A set that is pending, rejected, withdrawn, held by another organisation or nobody, or a store that cannot
// be asked, leaves the digest out, and the plan refuses the run in fixed words (a run that left the fake out would only fail its tests in a confusing way).
//
// The store is a PORT: `FixtureReadPort` is the part of `FixtureStore` (test-env/fixture-store.ts) this module reads. The adapters over S3 and DynamoDB (s3-fakes-store) make the real one; until it is wired
// `AwsBrokerDependencies.fixtureStore` is absent and every fake is refused.
import { outsideDocsSourceOf, testEnvDependencyIdFromName, type OrgId, type TaskDependencyPlan, type TestEnvDependency, type TestEnvDependencyCandidate, type TestEnvironmentBody } from "@agentx/contracts";
import type { FixtureDenyFor, FixtureStore } from "./fixture-store.js";

/** What this module asks of the fixture store. */
export type FixtureReadPort = Pick<FixtureStore, "record" | "readApproved" | "deliver" | "specSlice" | "approvedOf">;

/**
 * How the install hands out the store (`AwsBrokerDependencies.fixtureStore`, made by `fixtureStoreForRoutes` of fixture-store-aws.ts from the install's fixture key): a factory that takes the production deny list the CALLER knows,
 * because the store scans a set against it at approve, deliver and read. A real `FixtureStore` satisfies the narrower port this module uses.
 */
export type FixtureStoreFactory = (denyFor: FixtureDenyFor) => FixtureReadPort;

/** The deny list of a read that scans nothing (`record` only reads a row): if the store ever asked for it, it would fail closed instead of scanning against an empty list. */
const NO_DENY_LIST: FixtureDenyFor = () => Promise.reject(new Error("a record read needs no production list"));

/** The store for a read of rows (`record`) only. Undefined without a factory. */
export const recordsOf = (factory: FixtureStoreFactory | undefined): Pick<FixtureReadPort, "record" | "approvedOf"> | undefined => factory?.(NO_DENY_LIST);

/** An approved fixture set, as the plan and the evidence need it. */
export interface ApprovedFixture {
  digest: string;
  family: string;
  /** `recorded` when a recorder made it, `hand_written` when a person did (the less trusted word is the fallback elsewhere). */
  origin: "recorded" | "hand_written";
}

const fakeDigestOf = (backing: TestEnvDependency["backing"] | undefined): string | undefined => (backing?.kind === "fake" ? backing.fixtureSetRef : undefined);

/** The distinct fixture set digests an environment's dependencies name, in order, for the checks and for the working sandbox. */
export function fixtureDigestsOfEnvironment(body: Pick<TestEnvironmentBody, "dependencies">): string[] {
  const digests = (body.dependencies ?? []).flatMap((dependency) => [fakeDigestOf(dependency.backing), fakeDigestOf(dependency.workingBacking), fakeDigestOf(dependency.fallback)]);
  return [...new Set(digests.filter((digest): digest is string => digest !== undefined))];
}

/** The distinct fixture set digests a PLAN names (what a run is allowed to ask the broker to deliver). */
export function fixtureDigestsOfPlan(plan: { dependencies?: readonly TaskDependencyPlan[] | undefined } | undefined): string[] {
  return [...new Set((plan?.dependencies ?? []).flatMap((dependency) => (dependency.backing === "fake" && dependency.fake !== undefined ? [dependency.fake.fixtureSetRef] : [])))];
}

/**
 * The approved sets among those the environment names, by digest. Never throws. A set counts only if its row says `approved` and clean for this organisation and this project, and the row's own org, project and digest are what
 * was asked (the store checks that too; this is the plan's second look). An environment of project B that names project A's digest finds nothing (H1).
 */
export async function approvedFixturesOf(store: Pick<FixtureReadPort, "record"> | undefined, orgId: OrgId, project: string, body: Pick<TestEnvironmentBody, "dependencies">): Promise<ReadonlyMap<string, ApprovedFixture>> {
  const found = new Map<string, ApprovedFixture>();
  if (store === undefined) return found;
  for (const digest of fixtureDigestsOfEnvironment(body)) {
    try {
      const answer = await store.record(orgId, project, digest);
      if (!answer.ok) continue;
      const row = answer.record;
      if (row.status !== "approved" || row.scanClean !== true || row.orgId !== orgId || row.project !== project || row.digest !== digest) continue;
      found.set(digest, { digest, family: row.family, origin: row.origin === "recorded" ? "recorded" : "hand_written" });
    } catch {
      // A store that cannot be asked approves nothing.
    }
  }
  return found;
}

/**
 * The approved sets of this project for the dependency ids given (a service's fake, e.g. the one drafted from its public docs), as the plan needs them. Never throws; a store that cannot be asked, or a set whose row is not
 * approved and clean for THIS org and project, finds nothing. The newest approved set of an id comes first, and an `imported` set is `hand_written` to the chooser (the less trusted word).
 */
export async function approvedFixturesForDependencies(store: Pick<FixtureReadPort, "approvedOf"> | undefined, orgId: OrgId, project: string, dependencyIds: readonly string[]): Promise<ApprovedFixture[]> {
  if (store === undefined) return [];
  const found: ApprovedFixture[] = [];
  for (const id of [...new Set(dependencyIds)]) {
    try {
      const answer = await store.approvedOf(orgId, project, id);
      if (!answer.ok) continue;
      for (const row of answer.records) found.push({ digest: row.digest, family: row.family, origin: row.origin === "recorded" ? "recorded" : "hand_written" });
    } catch {
      // A store that cannot be asked approves nothing.
    }
  }
  return found;
}

/**
 * The dependency ids a fake of these candidates would be filed under: for an outside API the service's name from the documentation table (`stripe`). The proposal's own naming, so the lookup and the proposal agree. Candidates
 * of any other family name nothing. A host with no entry in the table is filed under its own name (the drafter files a fake of it so).
 */
export const fakeDependencyIdsOf = (candidates: readonly Pick<TestEnvDependencyCandidate, "family">[]): string[] =>
  candidates.flatMap((candidate) => (candidate.family.startsWith("http:") ? [testEnvDependencyIdFromName(outsideDocsSourceOf(candidate.family.slice(5))?.name ?? candidate.family.slice(5))] : []));
