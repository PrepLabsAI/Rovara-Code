// Owner decision 2026-12-05 (beta walk, 5 December): a company whose only person is its owner can merge in Rovara. Rovara's own rule (self-approval off) needs an approval from someone other than whoever asked for
// the task; in a company of one nobody else exists, so the merge panel said "Waiting for a teammate to approve the pull request on GitHub" for ever. core/merge/solo-owner.ts waives ONLY that second-approver rule, only for a
// live owner who is the company's only person, only while every other gate passes, and never against GitHub's own branch rules or required reviews.
// Each case below is the world on the fake GitHub host (tests/support/merge-world.ts) with self-approval OFF, the way a hosted project is by default.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, change, type AuditEvent, type CodeHost, type MergeTrackingItem, type OrgId, type OrgRole } from "@agentx/contracts";
import { FakeHostModel } from "@agentx/broker/fakes";
import { MERGE_RESULT_AUDIT, routeHostedMerge, type HostedMergeWiring } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { mergeReadiness, mergeStateOf, prepareMerge, riskOfTask, type ReadinessInput } from "../../packages/broker/src/core/merge/merge.js";
import { MERGE_APPROVAL_WAIVED_AUDIT, SOLO_OWNER_BASIS, SOLO_OWNER_WORDS, hostHoldOf, onlyOwnerAmong, type SoloOwnerReader } from "../../packages/broker/src/core/merge/solo-owner.js";
import { readMergeTracking, taskRecordKey } from "../../packages/broker/src/core/merge/store.js";
import { hostedSoloOwner, type MemberPages } from "../../packages/broker/src/aws/hosted-solo-owner.js";
import { hostedMergeApprovers } from "../../packages/broker/src/aws/hosted-merge-approvers.js";
import { CODE_AUDIT_ACTIONS } from "@preplabsai/rovara-code-api";
import { ORG, TASK_ID, githubShapedHost, mergeWorld, pressAsOwner, type MergeWorld } from "../support/merge-world.js";

type HostState = "clear" | "blocked" | "unknown";
const asked = { count: 0 };
const owner = (answer: boolean | "throws"): SoloOwnerReader => ({ isSoleOwner: async () => { asked.count += 1; if (answer === "throws") throw new Error("people unreadable"); return answer; } });
const noApproval = { review: "not_requested", approval: undefined } as unknown as Partial<MergeTrackingItem>;

/** The fake host answering as GitHub does about its own branch rules: `clear`, `blocked` (a required review or rule holds it) or `unknown` (not computed yet). */
function ruledHost(model: FakeHostModel, state: { value: HostState }): CodeHost {
  const base = githubShapedHost(model);
  return Object.create(base, { changeRequestStatus: { value: async (...args: Parameters<CodeHost["changeRequestStatus"]>) => {
    const status = await base.changeRequestStatus(...args);
    return state.value === "clear" ? status : { ...status, mergeableState: state.value };
  } } }) as CodeHost;
}

async function soloWorld(options: { sole?: boolean | "throws"; selfApproval?: boolean; seed?: Partial<MergeTrackingItem>; host?: HostState; unlinked?: boolean; pullRequests?: Array<{ repositoryId: string; number: number }> } = {}) {
  asked.count = 0;
  const state = { value: options.host ?? "clear" };
  const world: MergeWorld = await mergeWorld({ allowSelfApproval: options.selfApproval ?? false, codeHost: (model) => ruledHost(model, state), ...(options.pullRequests === undefined ? {} : { pullRequests: options.pullRequests }) });
  await world.seedTracking(options.seed ?? noApproval);
  const reader = owner(options.sole ?? true);
  // As the hosted install is: every presser needs a linked GitHub account (the owner's is "7" unless the case says it is unlinked).
  const people = { ...world.deps.people, hostAccountOf: async () => (options.unlinked === true ? undefined : "7") };
  const deps = { ...world.deps, people, soloOwner: reader, requirePassingCi: true, requirePresserAccount: true };
  const pr = world.prs[0]!;
  const merges = vi.spyOn(pr.model, "merge");
  const view = async () => mergeStateOf(deps, await world.task(), await readMergeTracking(world.store, TASK_ID, ORG), "owner-1");
  const press = async () => pressAsOwner(deps, await prepareMerge(deps, { taskId: TASK_ID, requestId: randomUUID(), presserPersonId: "owner-1" }), { presserPersonId: "owner-1" });
  return { world, deps, reader, state, pr, merges, view, press };
}

describe("a solo owner can merge", () => {
  it("the merge read is ready, names the waiver, and the press merges, audits it with its claim, and writes the Activity line", async () => {
    const w = await soloWorld();
    expect(await w.view()).toMatchObject({ view: { ready: true }, approvalWaived: SOLO_OWNER_BASIS });
    const result = await w.press();
    expect(result).toEqual({ status: "MERGED", pullRequests: [{ repositoryId: "app", number: w.pr.number }], approvalWaived: SOLO_OWNER_BASIS });
    expect(w.merges).toHaveBeenCalledTimes(1);
    // The audit rows: the claim's own fact names the waiver, and the waiver has its own fact, both staged with the claim.
    const waived = w.world.audit.events.filter((event) => event.action === MERGE_APPROVAL_WAIVED_AUDIT);
    expect(waived).toHaveLength(1);
    expect(waived[0]).toMatchObject({ companyId: ORG, actor: { type: "person", id: "owner-1" }, subject: { type: "task", id: TASK_ID }, details: { basis: SOLO_OWNER_BASIS, rule: "second_approval", number: w.pr.number } });
    expect((waived[0]!.details as Record<string, unknown>)["requestId"]).toEqual(expect.any(String));
    expect(w.world.audit.events.find((event) => event.action === "pull_request.merge_requested")).toMatchObject({ details: { approvalWaived: SOLO_OWNER_BASIS } });
    expect((await w.world.auditRows()).map((row) => (row as { action: string }).action)).toContain(MERGE_APPROVAL_WAIVED_AUDIT);
    // The task's Activity: the one sentence, naming who merged and why.
    expect(w.world.timeline.lines).toEqual([`Merged app pull request ${String(w.pr.number)} by the company owner without a second approval (only person in the company).`]);
    expect(w.world.timeline.lines[0]).toBe(SOLO_OWNER_WORDS.activity("app", w.pr.number));
  });

  it("works too when a reviewer approved it on GitHub but no member stands behind that approval", async () => {
    const withApproval = await soloWorld({ seed: {} });
    expect((await withApproval.press()).approvalWaived).toBe(SOLO_OWNER_BASIS);
  });

  it("the audit action is on the closed list the audit port types", () => {
    expect(CODE_AUDIT_ACTIONS).toContain(MERGE_APPROVAL_WAIVED_AUDIT);
  });
});

describe("an owner with another person who could approve still needs the approval", () => {
  it("the merge read and the press both refuse in Rovara's ordinary words, nothing is merged and nothing is audited as waived", async () => {
    const w = await soloWorld({ sole: false });
    expect(await w.view()).toMatchObject({ view: { ready: false, message: M.needsOtherApproval("Priya") } });
    expect((await w.view())!.approvalWaived).toBeUndefined();
    await expect(w.press()).rejects.toThrow(M.needsOtherApproval("Priya"));
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.world.audit.events).toEqual([]);
    expect(w.world.timeline.lines).toEqual([]);
  });

  it("a company whose people cannot be read keeps the lock (fail closed)", async () => {
    const w = await soloWorld({ sole: "throws" });
    expect(await w.view()).toMatchObject({ view: { ready: false, message: M.needsOtherApproval("Priya") } });
    await expect(w.press()).rejects.toThrow(M.needsOtherApproval("Priya"));
    expect(w.merges).not.toHaveBeenCalled();
  });

  it("an install that gives no reader never waives", async () => {
    const w = await soloWorld();
    const { soloOwner, ...without } = w.deps;
    void soloOwner;
    expect(await mergeStateOf(without, await w.world.task(), await readMergeTracking(w.world.store, TASK_ID, ORG), "owner-1")).toMatchObject({ view: { ready: false, message: M.needsOtherApproval("Priya") } });
  });
});

describe("who is the only person: onlyOwnerAmong and the hosted reader", () => {
  const owner1 = { personId: "o1", role: "owner" }, admin = { personId: "a1", role: "admin" }, member = { personId: "m1", role: "member" }, owner2 = { personId: "o2", role: "owner" };
  const people = (...members: Array<{ personId: string; role: string; revokedAt?: string }>) => ({ complete: true, members });

  it("a lone owner is; another owner, an admin or a member is someone who could approve", () => {
    expect(onlyOwnerAmong(people(owner1), "o1")).toBe(true);
    expect(onlyOwnerAmong(people(owner1, owner2), "o1")).toBe(false);
    expect(onlyOwnerAmong(people(owner1, admin), "o1")).toBe(false);
    expect(onlyOwnerAmong(people(owner1, member), "o1")).toBe(false);
  });

  it("a person who left does not count; any other live member row does, of any role (a role the core does not know, a service or bot identity: fail closed)", () => {
    expect(onlyOwnerAmong(people(owner1, { ...admin, revokedAt: "2026-12-01T00:00:00.000Z" }), "o1")).toBe(true);
    expect(onlyOwnerAmong(people(owner1, { personId: "x", role: "auditor" }), "o1")).toBe(false);
    expect(onlyOwnerAmong(people(owner1, { personId: "bot", role: "service" }), "o1")).toBe(false);
  });

  it("a non-owner solo member can't: the presser must be a live owner", () => {
    expect(onlyOwnerAmong(people(member), "m1")).toBe(false);
    expect(onlyOwnerAmong(people(admin), "a1")).toBe(false);
    expect(onlyOwnerAmong(people(owner1, { ...member }), "m1")).toBe(false);
    expect(onlyOwnerAmong(people(), "o1")).toBe(false);
    expect(onlyOwnerAmong(people({ ...owner1, revokedAt: "2026-12-01T00:00:00.000Z" }), "o1")).toBe(false);
  });

  it("an incomplete list is never an answer", () => {
    expect(onlyOwnerAmong({ complete: false, members: [owner1] }, "o1")).toBe(false);
  });

  const ID = (letter: string) => letter.repeat(64);
  function reader(rows: Array<{ personId: string; role: string; revokedAt?: string }>, live: Record<string, OrgRole | undefined>, extra: { more?: boolean; throws?: boolean; otherCompany?: boolean } = {}) {
    const pages = vi.fn(async (_company: string, cursor?: string) => {
      if (extra.throws === true) throw new Error("table down");
      const first = cursor === undefined;
      return { members: (first || extra.more !== true ? rows : []).map((row) => ({ companyId: extra.otherCompany === true ? "org_bbbbbbbbbbbbbbbbbbbb" : ORG, ...row })), more: first && extra.more === true, ...(first && extra.more === true ? { cursor: "next" } : {}) };
    });
    const store: MemberPages = { listMembers: pages };
    return { reader: hostedSoloOwner({ company: ORG, store, membershipOf: async (id) => (live[id] === undefined ? undefined : { companyId: ORG, role: live[id] }) }), pages };
  }

  it("the hosted reader: a lone owner is the only person", async () => {
    const { reader: r } = reader([{ personId: ID("a"), role: "owner" }], { [ID("a")]: "owner" });
    expect(await r.isSoleOwner(ORG as OrgId, ID("a"))).toBe(true);
  });

  it("the hosted reader: another live member (any role), or a non-owner presser, is not", async () => {
    for (const role of ["owner", "admin", "member"] as const) {
      const { reader: r } = reader([{ personId: ID("a"), role: "owner" }, { personId: ID("b"), role }], { [ID("a")]: "owner", [ID("b")]: role });
      expect(await r.isSoleOwner(ORG as OrgId, ID("a"))).toBe(false);
    }
    const { reader: solo } = reader([{ personId: ID("c"), role: "member" }], { [ID("c")]: "member" });
    expect(await solo.isSoleOwner(ORG as OrgId, ID("c"))).toBe(false);
    const { reader: admin } = reader([{ personId: ID("c"), role: "admin" }], { [ID("c")]: "admin" });
    expect(await admin.isSoleOwner(ORG as OrgId, ID("c"))).toBe(false);
  });

  it("the hosted reader: the presser's role is read live, a removed row is checked against the live membership, and the list's mirror alone never decides", async () => {
    const { reader: demoted } = reader([{ personId: ID("a"), role: "owner" }], { [ID("a")]: "admin" });
    expect(await demoted.isSoleOwner(ORG as OrgId, ID("a"))).toBe(false);
    const gone = { personId: ID("b"), role: "admin", revokedAt: "2026-12-01T00:00:00.000Z" };
    const { reader: left } = reader([{ personId: ID("a"), role: "owner" }, gone], { [ID("a")]: "owner", [ID("b")]: undefined });
    expect(await left.isSoleOwner(ORG as OrgId, ID("a"))).toBe(true);
    const { reader: stillThere } = reader([{ personId: ID("a"), role: "owner" }, gone], { [ID("a")]: "owner", [ID("b")]: "admin" });
    expect(await stillThere.isSoleOwner(ORG as OrgId, ID("a"))).toBe(false);
  });

  it("the hosted reader: an owner of a different company, and an owner whose membership ended, are refused, and a row of any role counts as a person", async () => {
    const elsewhere = hostedSoloOwner({ company: ORG, membershipOf: async () => ({ companyId: "org_bbbbbbbbbbbbbbbbbbbb", role: "owner" }), store: { listMembers: async () => ({ members: [{ companyId: ORG, personId: ID("a"), role: "owner" }], more: false }) } });
    expect(await elsewhere.isSoleOwner(ORG as OrgId, ID("a"))).toBe(false);
    const { reader: ended } = reader([{ personId: ID("a"), role: "owner", revokedAt: "2026-12-01T00:00:00.000Z" }], { [ID("a")]: undefined });
    expect(await ended.isSoleOwner(ORG as OrgId, ID("a"))).toBe(false);
    const { reader: odd } = reader([{ personId: ID("a"), role: "owner" }, { personId: ID("b"), role: "auditor" }], { [ID("a")]: "owner", [ID("b")]: "auditor" as OrgRole });
    expect(await odd.isSoleOwner(ORG as OrgId, ID("a"))).toBe(false);
  });

  it("the hosted reader: another company, a list that is too long, a list that cannot be read, and a row of another company are all 'no' or an error, never a waiver", async () => {
    const { reader: r, pages } = reader([{ personId: ID("a"), role: "owner" }], { [ID("a")]: "owner" });
    expect(await r.isSoleOwner("org_bbbbbbbbbbbbbbbbbbbb", ID("a"))).toBe(false);
    expect(pages).not.toHaveBeenCalled();
    const { reader: endless } = reader([{ personId: ID("a"), role: "owner" }], { [ID("a")]: "owner" }, { more: true });
    expect(await endless.isSoleOwner(ORG as OrgId, ID("a"))).toBe(true);
    const never = hostedSoloOwner({ company: ORG, membershipOf: async () => ({ companyId: ORG, role: "owner" }), store: { listMembers: async () => ({ members: [], more: true, cursor: "again" }) } });
    expect(await never.isSoleOwner(ORG as OrgId, ID("a"))).toBe(false);
    const { reader: broken } = reader([], { [ID("a")]: "owner" }, { throws: true });
    await expect(broken.isSoleOwner(ORG as OrgId, ID("a"))).rejects.toThrow("table down");
    const { reader: foreign } = reader([{ personId: ID("a"), role: "owner" }], { [ID("a")]: "owner" }, { otherCompany: true });
    await expect(foreign.isSoleOwner(ORG as OrgId, ID("a"))).rejects.toThrow("another company");
  });
});

describe("GitHub's own rules are never waived", () => {
  it("a pull request GitHub holds (a required review or branch rule) keeps the lock and says GitHub requires it, in the read and in the press", async () => {
    const w = await soloWorld({ host: "blocked" });
    expect(await w.view()).toMatchObject({ view: { ready: false, message: SOLO_OWNER_WORDS.githubRequires } });
    expect((await w.view())!.approvalWaived).toBeUndefined();
    await expect(w.press()).rejects.toThrow(SOLO_OWNER_WORDS.githubRequires);
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.world.audit.events).toEqual([]);
  });

  it("GitHub starting to hold it between the read and the press stops the press (the press reads GitHub again)", async () => {
    const w = await soloWorld();
    const prepared = await prepareMerge(w.deps, { taskId: TASK_ID, requestId: randomUUID(), presserPersonId: "owner-1" });
    w.state.value = "blocked";
    await expect(pressAsOwner(w.deps, prepared, { presserPersonId: "owner-1" })).rejects.toThrow(SOLO_OWNER_WORDS.githubRequires);
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.world.audit.events).toEqual([]);
  });

  it("a state GitHub has not said yet, or a read that fails, keeps the lock with its own words", async () => {
    const unknown = await soloWorld({ host: "unknown" });
    expect(await unknown.view()).toMatchObject({ view: { ready: false, message: SOLO_OWNER_WORDS.unreadable } });
    await expect(unknown.press()).rejects.toThrow(SOLO_OWNER_WORDS.unreadable);
    expect(unknown.merges).not.toHaveBeenCalled();
    const failing = await soloWorld();
    const base = failing.deps.host;
    const deps = { ...failing.deps, host: { ...base, repository: async (...args: Parameters<typeof base.repository>) => { throw new Error(`down ${String(args[2])}`); } } };
    expect(await mergeStateOf(deps, await failing.world.task(), await readMergeTracking(failing.world.store, TASK_ID, ORG), "owner-1")).toMatchObject({ view: { ready: false, message: SOLO_OWNER_WORDS.unreadable } });
  });

  it("hostHoldOf: only a state GitHub names blocked holds, only an unsaid one is unknown", () => {
    expect((["clean", "unstable", "behind", "conflicted", "draft"] as const).map((mergeableState) => hostHoldOf({ state: "open", mergeableState }))).toEqual(["clear", "clear", "clear", "clear", "clear"]);
    expect(hostHoldOf({ state: "open", mergeableState: "blocked" })).toBe("blocked");
    expect(hostHoldOf({ state: "open", mergeableState: "unknown" })).toBe("unknown");
    expect(hostHoldOf({ state: "merged", mergeableState: "blocked" })).toBe("clear");
    // A state this code does not know is not known to be clear.
    expect(hostHoldOf({ state: "open", mergeableState: "has_hooks" as never })).toBe("unknown");
  });

  it("a second person joining after the check and before the claim stops the press: nothing is merged, claimed or audited as waived", async () => {
    const w = await soloWorld();
    const prepared = await prepareMerge(w.deps, { taskId: TASK_ID, requestId: randomUUID(), presserPersonId: "owner-1" });
    // The press asks twice while it judges (its readiness, then the merge's own check) and sees one person; the question right before the claim sees the newcomer.
    const answers = [true, true, false];
    const joining: SoloOwnerReader = { isSoleOwner: async () => answers.shift() ?? false };
    await expect(pressAsOwner({ ...w.deps, soloOwner: joining }, prepared, { presserPersonId: "owner-1" })).rejects.toThrow(SOLO_OWNER_WORDS.changed);
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.world.audit.events).toEqual([]);
    expect(w.world.timeline.lines).toEqual([]);
  });

  it("a multi-PR press asks the people once more BEFORE the first claim and never between pull requests: a person joining after the first merged does not leave a half merge", async () => {
    const w = await soloWorld({ pullRequests: [{ repositoryId: "app", number: 1 }, { repositoryId: "api", number: 1 }] });
    const prepared = await prepareMerge(w.deps, { taskId: TASK_ID, requestId: randomUUID(), presserPersonId: "owner-1" });
    const joined = { value: false };
    const reader: SoloOwnerReader = { isSoleOwner: async () => !joined.value };
    // Whichever pull request merges first, someone joins the company the moment it has merged.
    const [app, api] = w.world.prs.map((pr) => pr.model) as [FakeHostModel, FakeHostModel];
    const joining = (model: FakeHostModel) => (...args: Parameters<FakeHostModel["merge"]>) => { const answer = FakeHostModel.prototype.merge.apply(model, args); joined.value = true; return answer; };
    w.merges.mockImplementation(joining(app));
    const apiMerges = vi.spyOn(api, "merge").mockImplementation(joining(api));
    const result = await pressAsOwner({ ...w.deps, soloOwner: reader }, prepared, { presserPersonId: "owner-1" });
    expect(result.pullRequests).toHaveLength(2);
    expect(result.approvalWaived).toBe(SOLO_OWNER_BASIS);
    expect(w.merges).toHaveBeenCalledTimes(1);
    expect(apiMerges).toHaveBeenCalledTimes(1);
    expect(w.world.audit.events.filter((event) => event.action === MERGE_APPROVAL_WAIVED_AUDIT)).toHaveLength(2);
  });

  it("the waiver's audit facts and Activity line carry no secret, and say who, which task and pull request, and why", async () => {
    const w = await soloWorld();
    await w.press();
    const fact = w.world.audit.events.find((event) => event.action === MERGE_APPROVAL_WAIVED_AUDIT)!;
    expect(fact).toMatchObject({ actor: { type: "person", id: "owner-1" }, subject: { type: "task", id: TASK_ID }, details: { basis: SOLO_OWNER_BASIS, rule: "second_approval", number: w.pr.number } });
    expect(typeof fact.at).toBe("string");
    expect(JSON.stringify([fact, w.world.timeline.lines])).not.toMatch(/token|secret|password|@/iu);
  });
});

describe("a solo owner with no linked GitHub account", () => {
  it("is told to link it (the next step), never to wait for a teammate, in the read and the press; nothing merges", async () => {
    const w = await soloWorld({ unlinked: true });
    expect(await w.view()).toMatchObject({ view: { ready: false, message: M.linkGithub } });
    expect((await w.view())!.approvalWaived).toBeUndefined();
    await expect(w.press()).rejects.toThrow(M.linkGithub);
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.world.audit.events).toEqual([]);
  });

  it("an unlinked owner with someone else in the company keeps Rovara's ordinary words", async () => {
    const w = await soloWorld({ unlinked: true, sole: false });
    expect(await w.view()).toMatchObject({ view: { ready: false, message: M.needsOtherApproval("Priya") } });
  });
});

describe("every other gate still blocks a solo owner", () => {
  it.each<[string, Partial<MergeTrackingItem>, string]>([
    ["checks failing", { ...noApproval, ci: "failing", failingChecks: ["unit"] }, M.checks],
    ["a conflict", { ...noApproval, branch: "conflicted" }, M.conflicted("main")],
    ["a draft", { ...noApproval, draft: true }, "The pull request is a draft until Rovara has marked it ready"],
    ["a reviewer who asked for changes", { review: "changes_requested" }, M.changesRequested],
  ])("%s", async (_name, seed, words) => {
    const w = await soloWorld({ seed });
    const view = await w.view();
    expect(view).toMatchObject({ view: { ready: false } });
    expect((view!.view as { message: string }).message).toContain(words.slice(0, 40));
    expect(view!.approvalWaived).toBeUndefined();
    await expect(w.press()).rejects.toThrow();
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.world.audit.events).toEqual([]);
  });

  it("a closed task and a task that is still changing are refused first", async () => {
    const w = await soloWorld();
    await w.world.setWorkflow({ stage: "IMPLEMENT", state: "RUNNING" });
    expect(await w.view()).toMatchObject({ view: { ready: false, message: M.changing } });
    await expect(w.press()).rejects.toThrow(M.changing);
    expect(w.merges).not.toHaveBeenCalled();
  });

  it("with self-approval ON there is no second approver to waive: an approval from a writer is still what counts", async () => {
    const w = await soloWorld({ selfApproval: true, seed: noApproval });
    expect(await w.view()).toMatchObject({ view: { ready: false, message: M.needsWriteApproval("app") } });
    expect(asked.count).toBe(0);
    await expect(w.press()).rejects.toThrow(M.needsWriteApproval("app"));
    expect(w.merges).not.toHaveBeenCalled();
  });

  it("an ordinary approved merge never asks who is in the company, and writes no waiver", async () => {
    const w = await soloWorld({ selfApproval: true, seed: {} });
    expect((await w.press()).approvalWaived).toBeUndefined();
    expect(asked.count).toBe(0);
    expect(w.world.audit.events.map((event) => event.action)).toEqual(["pull_request.merge_requested"]);
    expect(w.world.timeline.lines).toEqual([]);
  });
});

describe("mergeReadiness with the waiver on", () => {
  const facts = { repositoryId: "app", number: 1, headSha: "a".repeat(40), state: "open" as const, draft: false, baseBranch: "main", ci: "passing" as const, branch: "up_to_date" as const, behindRequired: false };
  const input = (approval: ReadinessInput["approvals"] extends ReadonlyMap<string, infer A> ? A : never, extra: Partial<ReadinessInput> = {}): ReadinessInput => ({
    pullRequests: [facts], approvals: new Map([["app#1", approval]]),
    workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING" }, recordedBases: new Map([["app#1", "main"]]), presser: { hostUserId: undefined }, allowSelfApproval: false, requesterName: "Priya", ...extra,
  });
  const waived = (extra: Partial<ReadinessInput> = {}): Partial<ReadinessInput> => ({ soloOwnerWaiver: true, ...extra });

  it("waives only the refusals that say nobody else approved it, never the presser's own linked GitHub account", () => {
    const linked = { presser: { hostUserId: "7" } };
    for (const reason of ["none", "self_only", "unlinked_requester", "stale", "no_write"] as const) {
      expect(mergeReadiness(input({ approved: false, reason }, linked))).toMatchObject({ ready: false });
      expect(mergeReadiness(input({ approved: false, reason }, waived(linked)))).toEqual({ ready: true });
      // A presser with no linked account is refused with and without the waiver (the install's own rule, not an approval rule).
      expect(mergeReadiness(input({ approved: false, reason }, waived()))).toEqual({ ready: false, message: M.linkGithub });
      // ...even on an install that does not ask every presser for one: the waiver never drops the linked-account rule.
      expect(mergeReadiness(input({ approved: false, reason }, waived({ requirePresserAccount: false })))).toEqual({ ready: false, message: M.linkGithub });
    }
    for (const reason of ["changes_requested", "no_owner"] as const) expect(mergeReadiness(input({ approved: false, reason }, waived()))).toMatchObject({ ready: false });
  });

  it("the presser who approved it themselves may press under the waiver, and not without it", () => {
    const approvedByMe = { approved: true as const, by: { hostUserId: "7", login: "me" }, commitId: "a".repeat(40), approvers: [{ hostUserId: "7", login: "me" }] };
    const presser = { hostUserId: "7" };
    expect(mergeReadiness(input(approvedByMe, { presser }))).toEqual({ ready: false, message: M.presserApproved });
    expect(mergeReadiness(input(approvedByMe, waived({ presser })))).toEqual({ ready: true });
  });

  it("changes nothing for the other gates, and nothing with self-approval on", () => {
    expect(mergeReadiness(input({ approved: false, reason: "none" }, waived({ pullRequests: [{ ...facts, ci: "failing" }] })))).toEqual({ ready: false, message: M.checks });
    expect(mergeReadiness(input({ approved: false, reason: "none" }, waived({ pullRequests: [{ ...facts, branch: "conflicted" }] })))).toEqual({ ready: false, message: M.conflicted("main") });
    expect(mergeReadiness(input({ approved: false, reason: "none" }, waived({ allowSelfApproval: true })))).toEqual({ ready: false, message: M.needsWriteApproval("app") });
  });
});

// ---- the hosted route: the answer, the audit row of the result, and who may press

const OWNER = "owner-1";
async function hostedRoute(options: { sole?: boolean; host?: HostState; approvers?: HostedMergeWiring["approvers"]; role?: "owner" | "member" | "admin"; /** The caller (default: the task's requester). */ personId?: string; /** Other callers who may act on the task (a co-owner). */ coOwners?: string[] } = {}) {
  const state = { value: options.host ?? "clear" };
  const world: MergeWorld = await mergeWorld({ allowSelfApproval: false, codeHost: (model) => ruledHost(model, state) });
  await world.seedTracking(noApproval);
  await world.store.update({ key: taskRecordKey(TASK_ID), ops: [change.set(["companyId"], ORG), change.set(["developerId"], OWNER)] });
  const audited: AuditEvent[] = [];
  const audit = { stage: () => [], record: async (event: AuditEvent) => { audited.push(event); } };
  const flow = { store: world.store, companyId: ORG, access: { canAct: async (principal: { personId: string }) => principal.personId === OWNER || (options.coOwners ?? []).includes(principal.personId), canRead: async () => true } } as never;
  const wiring: HostedMergeWiring = {
    projectGrantRole: async () => undefined, afterMerge: async () => undefined, ...(options.approvers === undefined ? {} : { approvers: options.approvers }),
    // As hosted: every presser needs a linked GitHub account (the owner's is "7").
    merge: () => ({ ...world.deps, people: { ...world.deps.people, hostAccountOf: async () => "7" }, requirePresserAccount: true, requirePassingCi: true, soloOwner: owner(options.sole ?? true) }),
  };
  const call = async (method: "GET" | "POST", body?: unknown) => {
    const answer = await routeHostedMerge({
      request: { method, path: `/v1/app/tasks/${TASK_ID}/merge`, headers: {}, body: body === undefined ? undefined : JSON.stringify(body) } as never, path: `/v1/app/tasks/${TASK_ID}/merge`,
      principal: { companyId: ORG, personId: options.personId ?? OWNER, displayName: "P", roles: [], provider: "rovara" }, companyId: ORG, role: options.role ?? "owner", flow, wiring, audit, now: () => world.now.value, webApp: true,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Record<string, any> };
  };
  const shown = { expectedHeads: world.prs.map((pr) => ({ repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head })), risk: riskOfTask((await world.task()).workflow, await readMergeTracking(world.store, TASK_ID, ORG)).level };
  return { world, call, audited, shown, merges: vi.spyOn(world.prs[0]!.model, "merge") };
}

describe("the hosted merge route for a solo owner", () => {
  it("the read is ready with `approval` and Code's own `approvalNote`, and the press merges and records the waiver on its result row", async () => {
    const w = await hostedRoute();
    const read = await w.call("GET");
    expect(read).toMatchObject({ status: 200, body: { mayMerge: true, ready: true, approval: SOLO_OWNER_BASIS, approvalNote: SOLO_OWNER_WORDS.note } });
    const requestId = randomUUID();
    const pressed = await w.call("POST", { requestId, ...w.shown });
    expect(pressed).toMatchObject({ status: 200, body: { status: "MERGED" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
    const result = w.audited.find((event) => event.action === MERGE_RESULT_AUDIT);
    expect(result).toMatchObject({ details: { outcome: "merged", approvalWaived: SOLO_OWNER_BASIS, requestId } });
    expect(w.world.audit.events.map((event) => event.action)).toEqual(["pull_request.merge_requested", MERGE_APPROVAL_WAIVED_AUDIT]);
    expect(w.world.timeline.lines).toHaveLength(1);
  });

  it("with another person in the company the read is the ordinary refusal, with no `approval`, and the press is refused", async () => {
    const w = await hostedRoute({ sole: false });
    const read = await w.call("GET");
    expect(read.body).toMatchObject({ mayMerge: true, ready: false, message: M.needsOtherApproval("the owner") });
    expect(read.body["approval"]).toBeUndefined();
    expect(read.body["approvalNote"]).toBeUndefined();
    const refused = await w.call("POST", { requestId: randomUUID(), ...w.shown });
    expect(refused).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY" } } });
    expect(w.merges).not.toHaveBeenCalled();
    expect(w.audited.find((event) => event.action === MERGE_RESULT_AUDIT)).toMatchObject({ details: { outcome: "MERGE_NOT_READY" } });
  });

  it("GitHub requiring a review: the read says so plainly, the press is refused, nothing is merged", async () => {
    const w = await hostedRoute({ host: "blocked" });
    expect((await w.call("GET")).body).toMatchObject({ mayMerge: true, ready: false, message: SOLO_OWNER_WORDS.githubRequires });
    expect((await w.call("POST", { requestId: randomUUID(), ...w.shown })).status).toBe(409);
    expect(w.merges).not.toHaveBeenCalled();
  });
});

describe("G1205-242: the merge read names who can approve when it waits for another approver", () => {
  const people = [
    { personId: OWNER, name: "Priya Shah", role: "owner" },
    { personId: "admin-2", name: "Sam Lee", role: "admin" },
    { personId: "admin-3", name: "Alex Kim", role: "admin" },
  ];
  it("lists the display names and roles of the others who can approve, the task's own requester left out, and is additive (everything else in the answer is as before)", async () => {
    const w = await hostedRoute({ sole: false, approvers: async () => people });
    const read = await w.call("GET");
    expect(read.body).toMatchObject({ mayMerge: true, ready: false, message: M.needsOtherApproval("the owner"), approvers: [{ name: "Sam Lee", role: "admin" }, { name: "Alex Kim", role: "admin" }] });
    expect(JSON.stringify(read.body["approvers"])).not.toMatch(/admin-2|owner-1|personId/u);
    const plain = await (await hostedRoute({ sole: false })).call("GET");
    expect(plain.body["approvers"]).toBeUndefined();
    expect({ ...read.body, approvers: undefined }).toEqual({ ...plain.body, approvers: undefined });
  });

  it("carries no list when the merge waits for nothing of the kind, when nobody else can approve, or when the read of people fails (the answer is never an error for it)", async () => {
    const ready = await (await hostedRoute({ sole: true, approvers: async () => people })).call("GET");
    expect(ready.body).toMatchObject({ ready: true });
    expect(ready.body["approvers"]).toBeUndefined();
    const blocked = await (await hostedRoute({ host: "blocked", approvers: async () => people })).call("GET");
    expect(blocked.body["approvers"]).toBeUndefined();
    const alone = await (await hostedRoute({ sole: false, approvers: async () => [people[0]!] })).call("GET");
    expect(alone.body["approvers"]).toBeUndefined();
    const failing = await (await hostedRoute({ sole: false, approvers: async () => { throw new Error("people unreadable"); } })).call("GET");
    expect(failing).toMatchObject({ status: 200, body: { mayMerge: true, ready: false, message: M.needsOtherApproval("the owner") } });
    expect(failing.body["approvers"]).toBeUndefined();
  });

  it("names the approvers to the task's requester even as a plain member (they need to know whom to ask), never with an email or an id", async () => {
    const member = await (await hostedRoute({ sole: false, role: "member", approvers: async () => people })).call("GET");
    expect(member).toMatchObject({ status: 200, body: { mayMerge: true, ready: false, message: M.needsOtherApproval("the owner"), approvers: [{ name: "Sam Lee", role: "admin" }, { name: "Alex Kim", role: "admin" }] } });
    expect(JSON.stringify(member.body["approvers"])).not.toMatch(/admin-2|admin-3|owner-1|personId/u);
    const emailed = await (await hostedRoute({ sole: false, role: "member", approvers: async () => [...people, { personId: "admin-4", name: "sam@example.test", role: "admin" }, { personId: "admin-5", name: "Sam <sam@example.test>", role: "admin" }] })).call("GET");
    expect(JSON.stringify(emailed.body["approvers"]), "an email in place of a name is never shown").not.toContain("@");
    expect(emailed.body["approvers"]).toHaveLength(2);
    const admin = await (await hostedRoute({ sole: false, role: "admin", approvers: async () => people })).call("GET");
    expect(admin.body["approvers"]).toHaveLength(2);
  });

  it("names nobody to another viewer who is not an admin: a plain-member co-owner who may merge is told the merge waits, not by whom", async () => {
    const coOwner = await (await hostedRoute({ sole: false, role: "member", personId: "co-9", coOwners: ["co-9"], approvers: async () => people })).call("GET");
    expect(coOwner).toMatchObject({ status: 200, body: { mayMerge: true, ready: false } });
    expect(coOwner.body["approvers"]).toBeUndefined();
    const reader = await (await hostedRoute({ sole: false, role: "member", personId: "reader-8", approvers: async () => people })).call("GET");
    expect(reader).toMatchObject({ status: 200, body: { mayMerge: false } });
    expect(reader.body["approvers"]).toBeUndefined();
    const companyAdmin = await (await hostedRoute({ sole: false, role: "admin", personId: "admin-2", approvers: async () => people })).call("GET");
    expect(companyAdmin.body["approvers"], "a company admin who is not the requester still sees them (themselves included)").toEqual(expect.arrayContaining([{ name: "Alex Kim", role: "admin" }]));
  });

  it("is capped, and a person without a name is never listed", async () => {
    const many = Array.from({ length: 25 }, (_, index) => ({ personId: `p${String(index)}`, name: index === 0 ? "" : `Person ${String(index)}`, role: "admin" }));
    const read = await (await hostedRoute({ sole: false, approvers: async () => many })).call("GET");
    expect((read.body["approvers"] as unknown[]).length).toBe(10);
    expect(JSON.stringify(read.body["approvers"])).not.toContain('"name":""');
  });
});

describe("G1205-242: who can approve, from the company's own member list", () => {
  const members = (rows: Array<{ personId: string; role: OrgRole; revokedAt?: string }>): MemberPages => ({
    listMembers: async (company: OrgId) => ({ members: rows.map((row) => ({ companyId: company, ...row })), more: false }),
  });
  const build = (rows: Array<{ personId: string; role: OrgRole; revokedAt?: string }>, extra: { admins?: string[]; membership?: Record<string, { companyId: OrgId; role: OrgRole }> } = {}) => hostedMergeApprovers({
    company: ORG, store: members(rows), membershipOf: async (id) => extra.membership?.[id], projectAdmins: async () => extra.admins ?? [], displayNameOf: async (id) => ({ a: "Ana", b: "Ben", c: "  ", d: "Dee" } as Record<string, string>)[id],
  });
  it("lists live owners and admins whose role passes the merge row, by name, and no developer, member or revoked person", async () => {
    const found = await build([{ personId: "a", role: "owner" }, { personId: "b", role: "admin" }, { personId: "c", role: "admin" }, { personId: "d", role: "admin", revokedAt: "2026-12-01T00:00:00Z" }, { personId: "e", role: "member" }])("alpha");
    expect(found.map((person) => [person.name, person.role])).toEqual([["Ana", "owner"], ["Ben", "admin"]]);
  });
  it("adds a project administrator whose live membership is in this company, and never one of another company or none", async () => {
    const found = await build([{ personId: "a", role: "owner" }], { admins: ["d", "x", "y"], membership: { d: { companyId: ORG, role: "member" }, x: { companyId: "org_zzzzzzzzzzzzzzzzzzzz", role: "member" } } })("alpha");
    expect(found.map((person) => person.name)).toEqual(["Ana", "Dee"]);
  });
  it("throws when a row names another company or the list is longer than the cap, so the answer carries no list", async () => {
    const other: MemberPages = { listMembers: async () => ({ members: [{ companyId: "org_zzzzzzzzzzzzzzzzzzzz", personId: "a", role: "owner" }] as never, more: false }) };
    await expect(hostedMergeApprovers({ company: ORG, store: other, membershipOf: async () => undefined, projectAdmins: async () => [], displayNameOf: async () => "x" })("alpha")).rejects.toThrow();
    const endless: MemberPages = { listMembers: async (company: OrgId) => ({ members: [{ companyId: company, personId: "a", role: "member" }] as never, more: true, cursor: "next" }) };
    await expect(hostedMergeApprovers({ company: ORG, store: endless, membershipOf: async () => undefined, projectAdmins: async () => [], displayNameOf: async () => "x" })("alpha")).rejects.toThrow();
  });
});
