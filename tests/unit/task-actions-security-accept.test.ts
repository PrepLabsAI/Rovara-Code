// K1, K4, K5 (one plan 1210, task page findings card): the action door's `findings.resolve` accepts a SECURITY finding when the press comes from the Rovara web app (the door's own surface "page" AND the verified web client), and only
// then. Slack and Linear refuse it with the same words. The tick ("You are accepting a security finding") and a reason are enforced by Code in the action's own form, only the task's owner or a People co-owner may press, the engine is told the
// real surface, and every accepted finding is recorded in the view's overrides and counted on the merge card.
import { describe, expect, it } from "vitest";
import { EMPTY_PROOF, TaskViewMergeApprovalSchema, type ActionDescription, type ActionResult, type ActionValues } from "@agentx/contracts";
import { describeAction, performRegistryAction, type ActionCaller, type ActionEnv } from "../../packages/broker/src/core/task-actions/index.js";
import { overridesOf, type OverrideRow } from "../../packages/broker/src/core/task-flow/overrides.js";
import { acceptedFindingsOf, mergeApprovalOf, viewOverridesOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { PARSER, TASK_ID, TOKEN, accessWithoutOwners, blockedReview, code, codingOperations, parserId, report, seed, stateOf, taskOf, tokenId, type Seeded } from "../support/task-actions-world.js";

const both = () => blockedReview({}, [report("CRITIC", "FINDINGS", [PARSER]), report("SECURITY", "FINDINGS", [TOKEN])]);
const binding = { revision: 6, digest: code.digest };
const envOf = (world: Seeded): ActionEnv => ({ deps: world.h.deps, options: {} });
const TASK_PAGE = "https://app.example/tasks/the-task";
const ON_PAGE = "A security finding is accepted on the Rovara task page.";
const withLink = (env: ActionEnv): ActionEnv => ({ ...env, taskUrl: () => TASK_PAGE });
const chatEnvOf = (world: Seeded): ActionEnv => withLink({ ...envOf(world), chat: true });
const webCaller = (world: Seeded): ActionCaller => ({ ...world.h.owner, companyRole: undefined, webApp: true });
const plainCaller = (world: Seeded): ActionCaller => ({ ...world.h.owner, companyRole: undefined });
const SECURITY_REASON = "Test token only; rotated before launch.";
const TICK = "accept_risk";
const acceptSecurity = (extra: ActionValues = {}): ActionValues => ({ [parserId]: "FIX", [tokenId]: "ACCEPT", [`${tokenId}#note`]: SECURITY_REASON, ...extra });
let counter = 0;
const pressOf = (via: string, values: ActionValues, confirmDigest?: string) => ({ actionId: "findings.resolve", taskId: TASK_ID, binding, values, requestKey: `security-accept-${String(++counter)}`, via, ...(confirmDigest === undefined ? {} : { confirmDigest }) });
const described = async (world: Seeded, caller: ActionCaller, values: ActionValues, env: ActionEnv = envOf(world)): Promise<Extract<ActionDescription, { status: "ok" }>> => {
  const out = await describeAction(env, caller, { actionId: "findings.resolve", taskId: TASK_ID, binding, values });
  expect(out.status).toBe("ok");
  return out as Extract<ActionDescription, { status: "ok" }>;
};
const refused = (result: ActionResult): Extract<ActionResult, { status: "refused" }> => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };
const pressWeb = async (world: Seeded, values: ActionValues, caller: ActionCaller = webCaller(world)): Promise<ActionResult> => {
  const digest = (await described(world, caller, values)).confirmDigest;
  return performRegistryAction(envOf(world), caller, pressOf("page", values, digest));
};

describe("K1: a security finding is accepted from the web page", () => {
  it("accepts a security finding pressed from the page with a reason and the tick, and tells the engine the surface is the page", async () => {
    const world = await seed({ workflow: both() });
    const result = await pressWeb(world, acceptSecurity({ security_ack: TICK }));
    expect(result.status).toBe("started");
    const task = await taskOf(world.h);
    expect(task.workflow!.acceptedFindings?.map((finding) => finding.role)).toEqual(["SECURITY"]);
    const audit = world.h.audit.find((event) => event.action === "task.findings_resolved");
    expect(audit?.details).toMatchObject({ method: "page", securityAccepted: 1, accepted: 1 });
  });

  it("refuses without the reason, or without the tick, and writes nothing", async () => {
    const world = await seed({ workflow: both() });
    const before = await stateOf(world.h);
    const noReason = acceptSecurity({ security_ack: TICK, [`${tokenId}#note`]: "" });
    expect(refused(await pressWeb(world, noReason))).toMatchObject({ writes: "none" });
    const noTick = refused(await pressWeb(world, acceptSecurity()));
    expect(noTick).toMatchObject({ reason: "needs_input", writes: "none" });
    expect(noTick.said).toContain("security finding");
    expect(refused(await pressWeb(world, acceptSecurity({ security_ack: "yes" })))).toMatchObject({ reason: "needs_input", writes: "none" });
    expect(await stateOf(world.h)).toEqual(before);
    expect(await codingOperations(world.h)).toHaveLength(0);
  });

  it("refuses a person who is not the task's owner or a co-owner, even from the page", async () => {
    const viewer = await seed({ workflow: both(), access: accessWithoutOwners() });
    const before = await stateOf(viewer.h);
    const values = acceptSecurity({ security_ack: TICK });
    expect(refused(await performRegistryAction(envOf(viewer), webCaller(viewer), pressOf("page", values, "0".repeat(64))))).toMatchObject({ reason: "not_yours", code: "FORBIDDEN", writes: "none" });
    const stranger = await seed({ workflow: both() });
    expect(refused(await performRegistryAction(envOf(stranger), { principal: stranger.h.guest.principal, webApp: true }, pressOf("page", values, "0".repeat(64))))).toMatchObject({ reason: "not_found", writes: "none" });
    expect(await stateOf(viewer.h)).toEqual(before);
  });

  it("refuses from Slack and Linear with the same words, even with the tick, and from a client that is not the web app", async () => {
    const world = await seed({ workflow: both() });
    const before = await stateOf(world.h);
    const values = acceptSecurity({ security_ack: TICK });
    const digest = (await described(world, plainCaller(world), values, chatEnvOf(world))).confirmDigest;
    for (const via of ["slack", "linear"]) {
      const out = refused(await performRegistryAction(chatEnvOf(world), plainCaller(world), pressOf(via, values, digest)));
      expect(out).toMatchObject({ reason: "needs_web", code: "TASK_ACTION_NEEDS_WEB", writes: "none", said: `${ON_PAGE} Open task: ${TASK_PAGE}` });
    }
    // The door's surface name alone is not enough: a token of another client (not the web app) is refused the same way.
    const tool = refused(await performRegistryAction(withLink(envOf(world)), plainCaller(world), pressOf("page", values, digest)));
    expect(tool).toMatchObject({ reason: "needs_web", writes: "none", said: `${ON_PAGE} Open task: ${TASK_PAGE}` });
    // And a web client claim without the page surface (a chat press) is refused too.
    expect(refused(await performRegistryAction(chatEnvOf(world), webCaller(world), pressOf("slack", values, digest)))).toMatchObject({ reason: "needs_web", writes: "none" });
    expect(await stateOf(world.h)).toEqual(before);
  });

  it("says the design's words alone where the surface has no link to the task, and the link after them where it has one", async () => {
    const world = await seed({ workflow: both() });
    const values = acceptSecurity({ security_ack: TICK });
    const digest = (await described(world, plainCaller(world), values, chatEnvOf(world))).confirmDigest;
    expect(refused(await performRegistryAction(chatEnvOf(world), plainCaller(world), pressOf("linear", values, digest)))).toMatchObject({ reason: "needs_web", said: `${ON_PAGE} Open task: ${TASK_PAGE}` });
    expect(refused(await performRegistryAction({ ...envOf(world), chat: true }, plainCaller(world), pressOf("linear", values, digest)))).toMatchObject({ reason: "needs_web", said: ON_PAGE });
  });

  it("leaves non-security findings as they were: the code review's accept needs no tick, and Fix on a security finding works from Slack", async () => {
    const world = await seed({ workflow: both() });
    const codeAccept: ActionValues = { [parserId]: "ACCEPT", [`${parserId}#note`]: "A footer we drop on purpose.", [tokenId]: "FIX" };
    const out = await described(world, plainCaller(world), codeAccept, chatEnvOf(world));
    expect(out.spec.fields.map((field) => field.id)).toEqual(["findings"]);
    expect(await performRegistryAction(chatEnvOf(world), plainCaller(world), pressOf("slack", codeAccept, out.confirmDigest))).toMatchObject({ status: "started" });
    expect((await taskOf(world.h)).workflow!.acceptedFindings?.map((finding) => finding.role)).toEqual(["CRITIC"]);
    const slack = await seed({ workflow: both() });
    expect(await performRegistryAction(chatEnvOf(slack), plainCaller(slack), pressOf("slack", { [parserId]: "FIX", [tokenId]: "FIX" }))).toMatchObject({ status: "started" });
  });
});

describe("K5: the security tick is in the form", () => {
  it("adds the required tick, with its heading, only when a security finding is set to Accept", async () => {
    const world = await seed({ workflow: both() });
    const plain = await described(world, webCaller(world), { [parserId]: "ACCEPT", [`${parserId}#note`]: "Known.", [tokenId]: "FIX" });
    expect(plain.spec.fields.map((field) => field.id)).toEqual(["findings"]);
    const security = await described(world, webCaller(world), acceptSecurity());
    const tick = security.spec.fields.find((field) => field.id === "security_ack");
    expect(tick).toMatchObject({ kind: "choice", required: true, checkbox: true, heading: "You are accepting a security finding", options: [{ value: TICK, label: "I have read this security finding and I accept the risk for this change" }] });
    expect(security.confirm!.lines.join("\n")).toContain("Your name and reason are recorded on the task and in the pull request.");
    expect(security.confirm!.lines.join("\n")).toContain(SECURITY_REASON);
  });
});

describe("K4: an accepted finding is recorded in the overrides", () => {
  it("records who, when, the reason and the kind, security or not, bound to the code, and the view lists them", async () => {
    const world = await seed({ workflow: both() });
    const both2: ActionValues = { [parserId]: "ACCEPT", [`${parserId}#note`]: "A footer we drop on purpose.", [tokenId]: "ACCEPT", [`${tokenId}#note`]: SECURITY_REASON, security_ack: TICK };
    expect((await pressWeb(world, both2)).status).toBe("started");
    const rows = await overridesOf(world.h.store, TASK_ID);
    expect(rows.map((row) => row.kind).sort()).toEqual(["finding_accept", "security_finding_accept"]);
    expect(rows.find((row) => row.kind === "security_finding_accept")).toMatchObject({ reason: SECURITY_REASON, candidateDigest: code.digest, personId: "local-owner" });
    const shown = viewOverridesOf(rows)!;
    expect(shown.map((row) => row.kind).sort()).toEqual(["finding_accept", "security_finding_accept"]);
    expect(shown.every((row) => row.by !== "" && row.at !== "" && row.reason !== "")).toBe(true);
  });

  it("shows the newest 20 overrides, oldest first, so many accepted findings never hide a later security accept", () => {
    const row = (index: number, kind: OverrideRow["kind"] = "finding_accept"): OverrideRow => ({ kind, taskId: TASK_ID, requestId: `r.${String(index)}`, personId: "p", name: "Abhi", reason: `reason ${String(index)}`, at: `2026-12-13T00:00:${String(index).padStart(2, "0")}.000Z` });
    const rows = [...Array.from({ length: 24 }, (_, index) => row(index)), row(30, "security_finding_accept")];
    const shown = viewOverridesOf(rows)!;
    expect(shown).toHaveLength(20);
    expect(shown.at(-1)).toMatchObject({ kind: "security_finding_accept", reason: "reason 30" });
    expect(shown[0]).toMatchObject({ reason: "reason 5" });
  });

  it("records nothing for a fix", async () => {
    const world = await seed({ workflow: both() });
    expect(await performRegistryAction(envOf(world), webCaller(world), pressOf("page", { [parserId]: "FIX", [tokenId]: "FIX" }))).toMatchObject({ status: "started" });
    expect(await overridesOf(world.h.store, TASK_ID)).toEqual([]);
  });
});

describe("K4: the merge card carries the accepted findings of this code", () => {
  it("counts the findings accepted for the current code, names who, and leaves out those of other code and any fix", async () => {
    const world = await seed({ workflow: both() });
    await pressWeb(world, { [parserId]: "ACCEPT", [`${parserId}#note`]: "A footer we drop on purpose.", [tokenId]: "ACCEPT", [`${tokenId}#note`]: SECURITY_REASON, security_ack: TICK });
    const rows = await overridesOf(world.h.store, TASK_ID);
    const accepted = acceptedFindingsOf(rows, code.digest);
    expect(accepted).toMatchObject({ count: 2, security: 1, by: [expect.any(String) as string] });
    expect(acceptedFindingsOf(rows, "f".repeat(64))).toBeUndefined();
    expect(acceptedFindingsOf(rows, undefined)).toBeUndefined();
    expect(acceptedFindingsOf([], code.digest)).toBeUndefined();
    // It rides on the merge approval (even with the count held back), and the tolerant reader keeps it.
    const approval = mergeApprovalOf({ action: { id: "task.merge", label: "Merge", allowed: true, kind: "primary" } } as never, EMPTY_PROOF, [], { countHeld: true, acceptedFindings: accepted });
    expect(approval?.acceptedFindings).toEqual(accepted);
    expect(TaskViewMergeApprovalSchema.parse(JSON.parse(JSON.stringify(approval))).acceptedFindings).toEqual(accepted);
  });
});
