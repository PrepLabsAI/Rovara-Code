// Fakes waiting for a person: the decision cards of the fixture sets a project has PENDING (drafted by Rovara from a service's public API documentation, or from the project's own OpenAPI file), and the handler that turns
// an approve or a reject on such a card into the fixture store's own decision. It decides nothing by itself:
//   - Who sees a card, and who may press it, is ONE rule read live: a company owner or admin, or the project's administrator (the rule that saves the Environment, `project.environment.save`: `mayAnswer`). A member with
//     no such standing sees nothing and a press is refused `forbidden`.
//   - The store's own gate is the second lock: `verifiedFixtureDecision` is minted here ONLY after that rule held, for this company, this project, this action and this digest, and the store accepts nothing else
//     (one use, one set). The digest is the card's content version: a card of an older set cannot approve a newer one.
//   - A card is built from the stored set (`review`: counts, samples, the source page, the calls it answers), never from anything a worker or a model sent now.
//   - A set the scan or the store refuses at approval (personal data, a production name, bytes that no longer hash) is `stale`: the card goes, nothing is approved.
import { orgProjectCatalogKey, projectPk, queryAll, when, type DocumentStore, type OrgId } from "@agentx/contracts";
import { FIXTURE_ROW_PREFIX } from "../core/test-env/fixture-index-document.js";
import { fixtureSetCardItem, verifiedFixtureDecision, type FixtureRecord, type FixtureStore } from "../core/test-env/fixture-store.js";
import type { DecisionItem } from "../core/decisions/project.js";
import type { KindHandler } from "../core/decisions/performer.js";
import type { DecisionCaller, PerformInput, PerformOutcome } from "../core/decisions/routes.js";

/** The most projects and sets one listing reads. */
export const FIXTURE_CARD_PROJECTS_MAX = 50;
export const FIXTURE_CARDS_MAX = 20;
const PARALLEL = 10;
const DIGEST = /^[a-f0-9]{64}$/u;

export interface FixtureCardSources {
  store: Pick<DocumentStore, "query">;
  fixtures: Pick<FixtureStore, "review">;
  /** Whether the viewer may decide a fake of this project, read live. */
  mayAnswer: (project: string) => Promise<boolean>;
  log: (entry: Record<string, unknown>) => void;
}

/** The pending sets of one project, newest first (rows of this org and project only; a row that does not read back is skipped). */
export async function pendingFixtureRecords(store: Pick<DocumentStore, "query">, orgId: OrgId, project: string): Promise<FixtureRecord[]> {
  const rows = await queryAll(store, { pk: projectPk(orgId, project), sk: { op: "beginsWith", prefix: FIXTURE_ROW_PREFIX }, filter: when.eq("status", "pending"), limit: 200 });
  return rows.flatMap((row) => (row["orgId"] === orgId && row["project"] === project && typeof row["digest"] === "string" && DIGEST.test(row["digest"]) ? [row as unknown as FixtureRecord] : []))
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
}

/** The cards for the pending fakes the viewer may decide. A project or a set that cannot be read lists none and is logged. */
export async function fixtureCardItems(deps: FixtureCardSources, companyId: OrgId): Promise<DecisionItem[]> {
  let names: string[];
  try {
    const page = await deps.store.query({ pk: orgProjectCatalogKey(companyId, "x").pk, sk: { op: "beginsWith", prefix: "PROJECT#" }, limit: FIXTURE_CARD_PROJECTS_MAX + 1 });
    names = page.items.flatMap((item) => (typeof item.sk === "string" && item.sk.startsWith("PROJECT#") && item.sk.length > "PROJECT#".length ? [item.sk.slice("PROJECT#".length)] : []));
  } catch { deps.log({ event: "core_engine.fixture_cards_unreadable", companyId }); return []; }
  const items: DecisionItem[] = [];
  const one = async (project: string): Promise<void> => {
    try {
      const pending = await pendingFixtureRecords(deps.store, companyId, project);
      if (pending.length === 0 || !(await deps.mayAnswer(project))) return;
      for (const record of pending.slice(0, FIXTURE_CARDS_MAX)) {
        const reviewed = await deps.fixtures.review(companyId, project, record.digest);
        if (!reviewed.ok) continue;
        items.push(fixtureSetCardItem({ record: reviewed.record, review: reviewed.review, project, openPath: `/app/projects/${encodeURIComponent(project)}?tab=environment`, schemaSynth: false }));
      }
    } catch { deps.log({ event: "core_engine.fixture_cards_project_unreadable", companyId }); }
  };
  const read = names.slice(0, FIXTURE_CARD_PROJECTS_MAX);
  for (let start = 0; start < read.length; start += PARALLEL) await Promise.all(read.slice(start, start + PARALLEL).map(one));
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface FixtureCardActing<C> {
  fixtures: Pick<FixtureStore, "approve" | "reject">;
  companyId: OrgId;
  /** The person's id for the audit trail of the store (a hash, never a name), or undefined when the caller is no member. */
  personOf: (caller: C) => string | undefined;
  /** Whether this caller may decide a fake of this project NOW (the same rule as the listing). */
  mayAnswer: (caller: C, project: string) => Promise<boolean>;
}

/** The handler for kind `approve_fixture_set`: approve and reject, each through a decision minted only for a person the rule lets decide. */
export function fixtureCardActs<C extends DecisionCaller>(deps: FixtureCardActing<C>): KindHandler<C> {
  const act = (action: "approve" | "reject") => async (caller: C, input: PerformInput): Promise<PerformOutcome> => {
    const item = input.item;
    if (item.kind !== "approve_fixture_set" || !DIGEST.test(item.contentVersion)) return { kind: "refused", reason: "unsupported" };
    const person = deps.personOf(caller);
    if (person === undefined || !(await deps.mayAnswer(caller, item.project).catch(() => false))) return { kind: "refused", reason: "forbidden" };
    const decision = verifiedFixtureDecision({ orgId: deps.companyId, project: item.project, actor: person, role: "maintainer", action, digest: item.contentVersion, signedInAt: undefined, schemaSynth: item.schemaSynth });
    if (decision === undefined) return { kind: "refused", reason: "forbidden" };
    const answer = action === "approve" ? await deps.fixtures.approve(deps.companyId, item.project, item.contentVersion, decision) : await deps.fixtures.reject(deps.companyId, item.project, item.contentVersion, decision);
    if (answer.ok) return { kind: "done" };
    return { kind: "refused", reason: answer.reason === "unauthorised" ? "forbidden" : answer.reason === "fresh_sign_in_required" ? "forbidden" : "stale" };
  };
  return { approve: act("approve"), reject: act("reject") };
}
