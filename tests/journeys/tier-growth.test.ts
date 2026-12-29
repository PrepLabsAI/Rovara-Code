// journey-gate: tier-growth
// Tier growth on the NORMAL flow (TIER-GROWTH-MERGE, fixed). A task with no lighter flow whose plan names a small change and whose pull request rates ABOVE that estimate: merge tracking records the growth
// (`flow.grewAfterBuild`, core/build-step/changed-files.ts:160) and the tier pass (tier-checks.ts) now runs the HIGHER tier's code and security reviews on the current head, as it always did for the lighter flow, and records the
// tier review (`recordTierReview`). Until it is on the record for the head the merge VIEW is not ready, the press is refused in the same words, the session says what runs, and the standing reads In review (running) or
// Needs you (could not run, found problems, the task's spending limit). On the real core and the real worker; a fake reviewer answers the install's model call (`tierReviewCall`), metered like any paid call (`tierReviewMeter`).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { GROWTH_WORDS, uncheckedCount, type MergeProofStanding, type WorkflowSnapshot } from "../../packages/contracts/src/index.js";
/** The merge tick for what the merge view showed (Couldn't check and Not proven need one tick, owner 2026-12-13): the count, or nothing when it asked none. */
// The tick as the website sends it: the count and what it is for (the readiness answer's `tickBasis`, OP-TICK 1225).
const tickOf = (view: { proof?: MergeProofStanding; tickBasis?: string }): { acceptUnchecked?: number; acceptedBasis?: string } => (view.proof === undefined || uncheckedCount(view.proof) === 0 ? {} : { acceptUnchecked: uncheckedCount(view.proof), ...(view.tickBasis === undefined ? {} : { acceptedBasis: view.tickBasis }) });

import { SESSION_FULL_REFRESH_MS } from "../../packages/broker/src/core/sessions/sweep.js";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, reviewerCallsPk } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { tierReviewTask } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { standingFactsOf } from "../../packages/broker/src/core/task-view/index.js";
import { stateOf as standingStateOf } from "../../packages/broker/src/core/task-view/state.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { JOURNEY_COMPANY } from "../support/core-browser-journey.js";
import { createJourneyWorld, MAYA, type JourneyWorld } from "./harness/hosted-core.js";
import { criticAnswer, decide, fixUntilPush, landPush, reviewRound } from "./harness/feedback.js";
import { clean, planUntilCard, startTask } from "./harness/task.js";
import { rateQuoteBody } from "../support/hosted-rate-quote.js";

let world: JourneyWorld | undefined;
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await world?.close(); world = undefined; });

/** A plan that names one file the way the estimate reads it (a cited code range: the claim's text alone names nothing, and an estimate with no file named is already "standard"): the repository's manifest. Estimate: small. */
const SMALL_PLAN = planAnswer(
  planDocument({ title: "Add the health endpoint", claims: [{ id: "1", text: "The service answers /health.", evidence: [{ kind: "code", path: "repo/demo/package.json", startLine: 1, endLine: 1, note: "The service's manifest." }] }] }),
  { checks: { checks: [{ label: "node runs", cwd: "repo/demo", executable: "node", args: ["--version"], proves: ["1", "nc1"] }], none_reason: null } },
);
const bash = (command: string) => [fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }), fauxAssistantMessage("I made the change.")];
/** `count` small TypeScript files in the repository's root: file0.ts, file1.ts... More than 3 files rates the diff "standard" (change-tier.ts `more_than_files`). */
const FILES = (count: number) => Array.from({ length: count }, (_, index) => `printf 'export const value${String(index)} = ${String(index)};\\n' > repo/demo/file${String(index)}.ts`).join(" && ");
/** One file of 450 lines: more than 400 lines of code rates the diff "risky" (`large_change`). */
const BIG = String.raw`node -e 'const fs=require("fs");fs.writeFileSync("repo/demo/big.ts",Array.from({length:450},(_,i)=>"export const line"+i+" = "+i+";").join("\n")+"\n")'`;
/** The tier checks (the model calls) are a pass of their own (`tier-checks`); the journeys give it a generous budget. */
const TIER_PASS_BUDGET_MS = 60_000;
const OWNER_STATE = { stage: "WAIT_FOR_MERGE", state: "WAITING", blockReason: undefined };

type FlowView = NonNullable<WorkflowSnapshot["flow"]>;
const taskOf = async (w: JourneyWorld, taskId: string) => (await w.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { status: string; workflow: WorkflowSnapshot };
const flowOf = async (w: JourneyWorld, taskId: string): Promise<FlowView> => (await taskOf(w, taskId)).workflow.flow!;
const stateOf = async (w: JourneyWorld, taskId: string) => { const { workflow } = await taskOf(w, taskId); return { stage: workflow.stage, state: workflow.state, blockReason: workflow.blockReason }; };
const tierReviews = (flow: FlowView) => (flow.quickChecks ?? []).filter((check) => (check.detail ?? "").startsWith("tier_review"));

/**
 * The MODEL GATEWAY the hosted root talks to, and what it was asked: the root is built with the gateway's address and the install's task-token key (`modelGateway`), so the grown tier's reviews go through the hosted
 * wiring (`core-host/hosted-tier-review.ts`: the task's own paid call over the gateway's agent route, its meter and cap), never through a reviewer put into the core's deps. Only the network is faked.
 * `mode`: answers, is down (503), or finds something that must be fixed. `spend`: whether the task's spending limit lets a call through (false: the gateway quotes a price no task cap can hold).
 */
interface Reviewer { other: string[]; mode: "ok" | "down" | "problem" | "notes" | "unreadable" | "old"; /** The security review is down while the code review answers. */ securityDown: boolean; spend: boolean; /** The exact text the model answers with (for a review it answers at all), when a test needs a shape the modes do not make: a cut answer, a quoted example. */ reply?: ((purpose: string, format: boolean) => string | undefined) | undefined; /** OP 1229: a call that carries the reply format is sent and never answered (a first use that outlasts the call): the gateway cannot say it was not charged. */ coldFormat?: boolean; /** Called as each review is answered (a test may move the clock there). */ onCall?: (purpose: string) => void; calls: Array<{ purpose: string; level: string | undefined; files: string[]; step: string | undefined; kind: string | undefined; ceiling: number | undefined; payer: string | undefined; models: string[] | undefined; /** The request carried a reply format. */ format: boolean }> }
const GATEWAY = "https://gateway.example";
/** The install's agent model (the deployment parameter the hosted root reads: no model is named in product code). */
const AGENT_MODEL = "claude-sonnet-4-6";
function installReviewer(w: JourneyWorld): Reviewer {
  const reviewer: Reviewer = { other: [], securityDown: false, mode: "ok", spend: true, calls: [] };
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== GATEWAY) return real(input, init);
    if (url.pathname === `/v1/service/companies/${JOURNEY_COMPANY}/rate-quote`) {
      const model = url.searchParams.get("model") ?? "";
      // The rate quote the next-call bound reads (the spending check before each call): a price for the model, so the bound is known (an unknown bound stops the run as unknown spend).
      if (url.searchParams.get("runPrice") !== "1") return Response.json(rateQuoteBody(model));
      const dear = reviewer.spend ? {} : { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000, cacheWriteUsdPerMillion: 1_000_000 };
      return Response.json({ runPrice: { ...runPriceFor(model, w.harness.world.clock.now), companyId: JOURNEY_COMPANY, catalogModel: model, ...dear } });
    }
    // The gateway also answers the company's rules (none) and offered models: a task cannot start on this install without those reads.
    if (url.pathname === "/v1/service/company-instructions") return Response.json({ company: (JSON.parse(init?.body as string) as { company: string }).company, version: "1", rules: [] });
    if (url.pathname === `/v1/service/companies/${JOURNEY_COMPANY}/offered-models`) return Response.json({ version: 1, models: [{ model: AGENT_MODEL }] });
    if (url.pathname !== "/v1/messages") { reviewer.other.push(url.pathname); return new Response("{}", { status: 404 }); }
    const token = new Headers(init?.headers).get("x-api-key") ?? "";
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString() || "{}") as { stp?: string; pay?: { kind?: string }; mdl?: string[]; reviewer?: { kind?: string; ceilingUsd?: number } };
    const prompt = (JSON.parse(init?.body as string) as { messages: Array<{ content: string }> }).messages[0]!.content;
    const data = /--- BEGIN UNTRUSTED DATA [^\n]*\n(.*)\n--- END/u.exec(prompt)?.[1];
    const format = (JSON.parse(init?.body as string) as { output_config?: unknown }).output_config !== undefined;
    const purpose = prompt.includes("You are the security reviewer") ? "security_review" : "code_review";
    reviewer.calls.push({ purpose, level: /needs (standard|risky) checks/u.exec(prompt)?.[1], files: data === undefined ? [] : (JSON.parse(data) as { files: string[] }).files, step: claims.stp, kind: claims.reviewer?.kind, ceiling: claims.reviewer?.ceilingUsd, payer: claims.pay?.kind, models: claims.mdl, format });
    if (format && reviewer.coldFormat === true) return new Response("{}", { status: 504 });
    // A gateway older than the tier_review kind refuses the grant.
    if (reviewer.mode === "old") return new Response("{}", { status: 401 });
    if (reviewer.mode === "down" || (reviewer.securityDown && purpose === "security_review")) return new Response("{}", { status: 503 });
    if (reviewer.mode === "unreadable") return new Response("not json", { status: 200 });
    reviewer.onCall?.(purpose);
    // The install's model is rated for the code review and not for the security review (the stop-gap ratings): a must-fix finding from the code review blocks, the same finding from the security review is a note ("notes": only the security review says it).
    const said = reviewer.reply?.(purpose, format);
    if (said !== undefined) return Response.json({ content: [{ type: "text", text: said }], usage: { input_tokens: 400, output_tokens: 40 } });
    const findings = reviewer.mode === "problem" && purpose === "code_review" ? [{ text: "an off by one in the loop", mustFix: true }] : reviewer.mode === "notes" && purpose === "security_review" ? [{ text: "a secret is logged", mustFix: true }] : [];
    return Response.json({ content: [{ type: "text", text: JSON.stringify({ findings }) }], usage: { input_tokens: 400, output_tokens: 40 } });
  });
  return reviewer;
}
/** Where the task stands for its owner: the pill and the status line the served standing and the sessions read (`standingStateOf` over the facts `standingFactsOf` gathers from the real store). */
async function standingOf(w: JourneyWorld, taskId: string) {
  const deps = w.harness.runtime.flow.deps;
  const state = standingStateOf(await standingFactsOf(deps, (await readTask(deps, taskId))!));
  return { pill: state.pill, state: state.status.state, reason: state.status.reason, next: state.status.next };
}
const IN_REVIEW = (level: string) => ({ pill: "in_review", state: "checking", reason: GROWTH_WORDS.runningReason(level), next: GROWTH_WORDS.nextRunning });
/** A pass of the reviews that could not run (the reviewer was down) and is asked again by itself: the card says it could not run, and why, never "is running" (beta 2026-12-01). */
const WHY_DOWN = GROWTH_WORDS.why["reviewer"]!;
const RETRYING = (level: string, why: string = WHY_DOWN) => ({ words: GROWTH_WORDS.retrying(level, why), standing: { pill: "in_review", state: "checking", reason: GROWTH_WORDS.retryingReason(level), next: GROWTH_WORDS.nextTryingAgain } });
const NEEDS_YOU = (reason: string, next: string = GROWTH_WORDS.nextNeedsYou) => ({ pill: "decision", state: "needs_you", reason, next });
const owedSummary = (level: string, state: "checking" | "needs_you") => ({ status: "waiting", step: state === "checking" ? `Running the ${level} reviews` : `The ${level} reviews need you`, state });

/** The task up to a draft pull request out of draft, CI green and a linked colleague's approval on its head, and merge tracking having read it twice. The plan is SMALL_PLAN; `command` is what the coder writes. */
async function build(w: JourneyWorld, command: string) {
  const taskId = await startTask(w);
  await planUntilCard(w, taskId, { plan: SMALL_PLAN });
  await w.approvePlan(taskId);
  expect((await w.runStep("IMPLEMENT", bash(command))).operation.status).toBe("SUCCEEDED");
  expect((await w.runStep("REVIEW", clean())).operation.status).toBe("SUCCEEDED");
  const pullRequest = await w.publish();
  pullRequest.draft.draft = false;
  await w.linkGithubAsConnected(MAYA, "maya-gh");
  await w.linkColleagueGithub("priya");
  approveHead(w, pullRequest, pullRequest.commit, "11");
  await w.runJobs();
  await w.runJobs(120, TIER_PASS_BUDGET_MS);
  return { taskId, pullRequest };
}
/** CI passes on `commit` and the linked colleague approves it (the code host's side of a head). */
function approveHead(w: JourneyWorld, pullRequest: Awaited<ReturnType<JourneyWorld["publish"]>>, commit: string, runId: string): void {
  const model = w.harness.world.host.model;
  model.setChecks(commit, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId }]);
  model.addReview(pullRequest.draft.id, { login: "priya", state: "APPROVED", revision: commit });
}
/** The merge button as the web app draws it (the view) alone: nothing is pressed. */
const viewOf = async (w: JourneyWorld, taskId: string) => (await w.maya("GET", `/v1/app/tasks/${taskId}/merge`)).body as { ready: boolean; message?: string };
/** The merge button as the web app draws it (the view), then the press the web app makes with what the view showed. */
async function press(w: JourneyWorld, taskId: string) {
  const seen = (await w.maya("GET", `/v1/app/tasks/${taskId}/merge`)).body as { mayMerge: boolean; ready: boolean; message?: string; risk: string; heads: unknown; proof?: MergeProofStanding };
  const answer = await w.maya("POST", `/v1/app/tasks/${taskId}/merge`, { requestId: randomUUID(), expectedHeads: seen.heads, risk: seen.risk, ...tickOf(seen) });
  return { view: { mayMerge: seen.mayMerge, ready: seen.ready, message: seen.message, risk: seen.risk }, status: answer.status, body: answer.body };
}
const REFUSED = (message: string) => ({ error: { code: "MERGE_NOT_READY", message } });
/** A teammate's comment, the owner's approval of its fix, the fix's coding step and its push, then CI and approval on the new head and merge tracking reading it twice. */
async function sendBack(w: JourneyWorld, taskId: string, pullRequest: Awaited<ReturnType<JourneyWorld["publish"]>>, comment: string, command: string) {
  w.harness.world.host.model.addDiscussionComment(pullRequest.draft.id, "priya", comment);
  const card = await reviewRound(w, taskId, criticAnswer("file0.ts"));
  expect((await decide(w, taskId, card, "APPROVE")).status).toBe(200);
  const landed = await landPush(w, await fixUntilPush(w, command));
  expect({ update: landed.update.status, result: landed.result.status }, "the core takes the push").toEqual({ update: 200, result: 200 });
  approveHead(w, pullRequest, landed.commit, "12");
  await w.runJobs();
  await w.runJobs(120, TIER_PASS_BUDGET_MS);
  return landed;
}
/** What the owner is shown besides the press: the session summary the web lists, and the decisions waiting for them. */
async function whatTheOwnerSees(w: JourneyWorld, taskId: string) {
  const sessions = (await w.maya("GET", "/v1/app/sessions")).body.sessions as Array<{ summary: { status: string; step: string; display: { state: string; next: string } } }>;
  const cards = (await w.maya("GET", "/v1/app/decisions")).body.cards as Array<{ taskId?: string }>;
  return { summary: { status: sessions[0]!.summary.status, step: sessions[0]!.summary.step, state: sessions[0]!.summary.display.state, next: sessions[0]!.summary.display.next }, cards: cards.filter((card) => card.taskId === taskId) };
}

describe("tier growth on the normal flow (no lighter flow)", () => {
  it("CONTROL: a small plan and a diff that stays small (one file) merges on the first press, no tier growth is recorded and no reviewer is asked", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    const { taskId, pullRequest } = await build(w, FILES(1));
    const flow = await flowOf(w, taskId);
    expect({ tier: flow.tier?.level, source: flow.tier?.source, estimate: flow.tierHistory?.[0]?.level, grew: flow.grewAfterBuild, skipped: flow.skippedSteps }, "the estimate was small and the diff is small").toEqual({ tier: "small", source: "diff", estimate: "small", grew: undefined, skipped: undefined });
    const pressed = await press(w, taskId);
    expect({ status: pressed.status, body: pressed.body, merged: pullRequest.draft.state }).toEqual({ status: 200, body: { status: "MERGED", pullRequests: [{ repositoryId: "demo", number: 1 }] }, merged: "merged" });
    expect(reviewer.calls, "a change that did not grow is asked of no reviewer").toEqual([]);
    w.proof.assertAllCore();
  }, 240_000);

  it("a small plan whose diff rates standard: the task reads In review with the reason, the merge view is not ready and the press says the same words while the standard reviews run; once both ran on the head it merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.mode = "down";
    const { taskId, pullRequest } = await build(w, FILES(4));
    const flow = await flowOf(w, taskId);
    expect(flow.tierHistory?.[0], "the plan-time estimate").toMatchObject({ level: "small", source: "estimate", kinds: ["dependency"], reasons: [] });
    expect(flow.tier, "the diff tier").toMatchObject({ level: "standard", source: "diff", reasons: [{ code: "more_than_files" }], headSha: pullRequest.commit });
    expect({ grew: flow.grewAfterBuild && { from: flow.grewAfterBuild.from, to: flow.grewAfterBuild.to }, skipped: flow.skippedSteps }, "grown, nothing skipped").toEqual({ grew: { from: "small", to: "standard" }, skipped: undefined });
    expect(reviewer.calls.length, "the reviews were asked for on the grown level (the model was down)").toBeGreaterThan(0);
    expect(reviewer.calls.every((call) => call.level === "standard")).toBe(true);
    // Paid as the task's own call: the gateway's agent route, a task token for the review step, the task's payer, the one model.
    expect(reviewer.calls.every((call) => call.step === "tier_review" && call.kind === "tier_review" && (call.ceiling ?? 0) > 0 && call.payer !== undefined && call.models?.length === 1), "through the hosted wiring, as a tier_review grant with a ceiling").toBe(true);
    // WHILE they run: In review with the reason, the view is not ready, the press says the same words, nothing merged, and the session says what runs.
    const words = RETRYING("standard").words;
    const pressed = await press(w, taskId);
    expect(pressed.view, "the view the person presses from").toEqual({ mayMerge: true, ready: false, message: words, risk: "low" });
    expect({ status: pressed.status, body: pressed.body }, "the press").toEqual({ status: 409, body: REFUSED(words) });
    expect(pullRequest.draft.state).toBe("open");
    expect(await standingOf(w, taskId)).toEqual(RETRYING("standard").standing);
    expect(await stateOf(w, taskId)).toEqual(OWNER_STATE);
    // The review's own records are not in the stamp of the task's record: the session is read again once its last full refresh is older than the age limit.
    await w.runJobs(SESSION_FULL_REFRESH_MS / 1000 + 1);
    expect(await whatTheOwnerSees(w, taskId), "no 'Ready to merge'").toEqual({ summary: { status: "waiting", step: "The standard reviews could not run; trying again", state: "checking", next: GROWTH_WORDS.nextTryingAgain }, cards: [] });
    // The reviewer is back: the next pass runs both reviews on this head and records the tier review.
    reviewer.mode = "ok";
    reviewer.calls.length = 0;
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(tierReviews(await flowOf(w, taskId)).map((check) => check.detail), "recorded for exactly this head, at the grown level").toEqual([`tier_review level=standard head=${pullRequest.commit}`]);
    expect(reviewer.calls.map((call) => call.purpose).sort(), "the code review and the security review").toEqual(["code_review", "security_review"]);
    expect(reviewer.calls.every((call) => call.level === "standard" && call.files.length === 4), "of the whole patch").toBe(true);
    // Wired by the hosted root (nothing was put into the core's deps by this test), and each call's usage is on the task's cost ledger, like any paid call of the task.
    const deps = w.harness.runtime.flow.deps;
    expect({ call: typeof deps.tierReviewCall, meter: typeof deps.tierReviewMeter }).toEqual({ call: "function", meter: "function" });
    expect(w.harness.db.find((row) => String(row.sk).startsWith("ENTRY#tier-review:")).length, "the two reviews' usage is booked on the task").toBe(2);
    const merged = await press(w, taskId);
    expect(merged.view).toEqual({ mayMerge: true, ready: true, message: undefined, risk: "low" });
    expect({ status: merged.status, body: merged.body, state: pullRequest.draft.state }).toEqual({ status: 200, body: { status: "MERGED", pullRequests: [{ repositoryId: "demo", number: 1 }] }, state: "merged" });
    w.proof.assertAllCore();
  }, 300_000);

  it("a second push that grows it further (standard to risky): the standard review of the old head does not count, the same round runs at risky on the new head, and then it merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    const { taskId, pullRequest } = await build(w, FILES(4));
    const first = tierReviews(await flowOf(w, taskId)).map((check) => check.detail);
    expect(first, "the standard reviews ran on the first head").toEqual([`tier_review level=standard head=${pullRequest.commit}`]);
    expect((await viewOf(w, taskId)).ready, "and it was ready").toBe(true);
    reviewer.mode = "down";
    reviewer.calls.length = 0;
    const landed = await sendBack(w, taskId, pullRequest, "Please add a long table.", BIG);
    const flow = await flowOf(w, taskId);
    expect(flow.tier, "the new head's diff tier").toMatchObject({ level: "risky", source: "diff", headSha: landed.commit });
    expect(flow.grewAfterBuild && { from: flow.grewAfterBuild.from, to: flow.grewAfterBuild.to }, "the higher growth is recorded").toEqual({ from: "small", to: "risky" });
    // The old head's standard review is on the record and is no help: the new head owes the risky reviews.
    expect(tierReviews(flow).map((check) => check.detail), "only the old head has a review").toEqual(first);
    const words = RETRYING("risky").words;
    const refused = await press(w, taskId);
    expect(refused.view, "not ready on the new head").toEqual({ mayMerge: true, ready: false, message: words, risk: "medium" });
    expect({ status: refused.status, body: refused.body }).toEqual({ status: 409, body: REFUSED(words) });
    expect(await standingOf(w, taskId)).toEqual(RETRYING("risky").standing);
    expect(reviewer.calls.every((call) => call.level === "risky")).toBe(true);
    reviewer.mode = "ok";
    reviewer.calls.length = 0;
    for (let pass = 0; pass < 4 && !tierReviews(await flowOf(w, taskId)).some((check) => (check.detail ?? "").includes(landed.commit)); pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(tierReviews(await flowOf(w, taskId)).map((check) => check.detail), "the risky review is recorded for the new head").toEqual([...first, `tier_review level=risky head=${landed.commit}`]);
    expect(reviewer.calls.map((call) => `${call.purpose}:${String(call.level)}`).sort()).toEqual(["code_review:risky", "security_review:risky"]);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("a send-back that brings the diff back to ONE file does not lower the bar: growth stays, the old head's review does not count, the standard reviews run on the new head, and the words never say 'more than 3 files'", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    const { taskId, pullRequest } = await build(w, FILES(4));
    const first = tierReviews(await flowOf(w, taskId)).map((check) => check.detail);
    expect(first).toEqual([`tier_review level=standard head=${pullRequest.commit}`]);
    reviewer.mode = "down";
    reviewer.calls.length = 0;
    const landed = await sendBack(w, taskId, pullRequest, "Please drop the extra files.", "rm repo/demo/file1.ts repo/demo/file2.ts repo/demo/file3.ts");
    const changed = execFileSync("git", ["-C", w.repository, "diff", "--name-only", w.baseCommit, "HEAD"], { encoding: "utf8" }).trim().split("\n");
    expect(changed, "the pull request now changes one file, which rates small (the control)").toEqual(["file0.ts"]);
    const flow = await flowOf(w, taskId);
    // Sticky: the level never goes down, and the growth stays, but the person is told the truth about THIS change.
    expect(flow.tier, "the tier on the new head").toMatchObject({ level: "standard", headSha: landed.commit });
    expect(flow.grewAfterBuild && { from: flow.grewAfterBuild.from, to: flow.grewAfterBuild.to }, "growth stays").toEqual({ from: "small", to: "standard" });
    expect(tierReviews(flow).map((check) => check.detail), "the old head's review is not this head's").toEqual(first);
    const refused = await press(w, taskId);
    expect(refused.view.ready).toBe(false);
    expect(refused.view.message).toBe(GROWTH_WORDS.running("standard"));
    expect(refused.view.message, "no words about files that are gone").not.toContain("3 files");
    expect(refused.status).toBe(409);
    expect(await standingOf(w, taskId)).toEqual(IN_REVIEW("standard"));
    reviewer.mode = "ok";
    reviewer.calls.length = 0;
    for (let pass = 0; pass < 4 && !tierReviews(await flowOf(w, taskId)).some((check) => (check.detail ?? "").includes(landed.commit)); pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => `${call.purpose}:${String(call.level)}:${call.files.join(",")}`).sort(), "both reviews, at standard, on the one-file patch").toEqual(["code_review:standard:file0.ts", "security_review:standard:file0.ts"]);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("CAP: the task's spending limit stops the extra review round; the person is told that (Needs you, the cap words), the merge view is not ready, nothing merges; once the limit lets it through the reviews run and it merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.spend = false;
    const { taskId, pullRequest } = await build(w, FILES(4));
    // The reviews' price is dear here, so what is left of the limit is less than they could cost: that cause has its own words (not "the task's spending limit").
    const words = GROWTH_WORDS.cap("standard", "room_short");
    const pressed = await press(w, taskId);
    expect(pressed.view).toEqual({ mayMerge: true, ready: false, message: words, risk: "low" });
    expect({ status: pressed.status, body: pressed.body }).toEqual({ status: 409, body: REFUSED(words) });
    expect(reviewer.calls, "no call was made past the limit").toEqual([]);
    // The log says which limit stopped it and that the review did not run for that reason (beta 2026-11-30: `grown=did_not_run` alone could not be told from an outage).
    expect(w.coreLogs.filter((line) => line["event"] === "tier_checks.done" && line["failure"] === "cap").length, "the pass logs the failure kind").toBeGreaterThan(0);
    expect(w.coreLogs.filter((line) => line["event"] === "tier_review.meter_refused").map((line) => line["reason"]).length, "the meter logs why it said no").toBeGreaterThan(0);
    // Rollback: the stored kind is still the one word `cap`; whose limit it was rides beside it in a `limit=` token.
    expect(JSON.stringify((await flowOf(w, taskId))?.quickChecks), "the record keeps the old kind and a separate limit token").toMatch(/did not run \(cap\); runs=0; limit=room_short/u);
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.cap("standard", "room_short"), GROWTH_WORDS.nextRaiseLimit));
    await w.runJobs(SESSION_FULL_REFRESH_MS / 1000 + 1);
    expect((await whatTheOwnerSees(w, taskId)).summary, "the list says it too (the stored summary is refreshed by the session sweep)").toMatchObject(owedSummary("standard", "needs_you"));
    expect(pullRequest.draft.state).toBe("open");
    reviewer.spend = true;
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(tierReviews(await flowOf(w, taskId))).toHaveLength(1);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("NOTES ONLY: a must-fix finding from a review the install's model is not rated for is a note, never 'the reviews found problems': the reviews pass, the head is recorded, and it merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.mode = "notes";
    const { taskId, pullRequest } = await build(w, FILES(4));
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(tierReviews(await flowOf(w, taskId)), "the review is recorded for the head: the finding was a note").toHaveLength(1);
    expect(JSON.stringify((await flowOf(w, taskId))?.quickChecks)).toMatch(/1 findings, 0 must be fixed/u);
    const pressed = await press(w, taskId);
    expect(pressed.view.message, "never the reviews-found-problems words").not.toBe(GROWTH_WORDS.foundProblems("standard"));
    expect({ status: pressed.status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("the reviews find something that must be fixed: Needs you with that reason, never ready, never merged", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.mode = "problem";
    const { taskId, pullRequest } = await build(w, FILES(4));
    const words = GROWTH_WORDS.foundProblems("standard");
    const pressed = await press(w, taskId);
    expect(pressed.view).toEqual({ mayMerge: true, ready: false, message: words, risk: "low" });
    expect({ status: pressed.status, body: pressed.body }).toEqual({ status: 409, body: REFUSED(words) });
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.foundProblems("standard")));
    expect(tierReviews(await flowOf(w, taskId)), "no review is recorded for a head with problems").toEqual([]);
    for (let pass = 0; pass < 2; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect((await press(w, taskId)).status, "more passes do not shop for a clean answer").toBe(409);
    expect(pullRequest.draft.state).toBe("open");
    w.proof.assertAllCore();
  }, 300_000);

  /** The page's own door for a person's Retry of the reviews: the status and the words it answered with. */
  const retryPress = async (w: JourneyWorld, taskId: string) => {
    const revision = ((await w.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { workflow: { revision: number } }).workflow.revision;
    const reply = await w.harness.core.coreTasks!.route({ method: "POST", path: `/v1/dev/tasks/${taskId}/actions/task.retry-reviews`, headers: {}, body: JSON.stringify({ requestId: randomUUID(), version: revision }) }, { developerId: MAYA.developerId, sessionId: "core", name: MAYA.name });
    return { status: reply?.statusCode, body: reply?.body };
  };
  const offered = async (w: JourneyWorld, taskId: string) => {
    const view = ((await w.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { view: { action?: { id: string }; secondary: Array<{ id: string }> } }).view;
    return [view.action?.id, ...view.secondary.map((entry) => entry.id)].includes("task.retry-reviews");
  };

  // OP-MUSTFIX 1225: an answer that was CUT (or is not valid JSON) but visibly holds a finding that must be fixed. It used to be "could not run, 0 must be fixed": the merge stayed blocked, but Retry was offered and pressed, and the next draw could pass.
  const CUT_WITH_MUST_FIX = '{"findings": [{"text": "the loop skips the last item", "mustFix": true}, {"text": "a second note that is cut off midw';
  it("a CUT answer that visibly holds a must-fix is a review that found one: the same words as a read must-fix, Retry is not offered and is refused, and the next draw cannot pass it", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.reply = (purpose) => (purpose === "code_review" ? CUT_WITH_MUST_FIX : undefined);
    const { taskId, pullRequest } = await build(w, FILES(4));
    const words = GROWTH_WORDS.foundProblems("standard");
    expect((await press(w, taskId)).view, "the merge view says the reviews found problems").toEqual({ mayMerge: true, ready: false, message: words, risk: "low" });
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.foundProblems("standard")));
    expect(await offered(w, taskId), "Retry is not offered where a must-fix was read").toBe(false);
    const asked = reviewer.calls.length;
    const refused = await retryPress(w, taskId);
    expect(refused.status, "Retry is refused").toBe(409);
    expect(String(refused.body), "in the words a read must-fix gets").toContain(GROWTH_WORDS.retryRefused.mustFix);
    for (let pass = 0; pass < 2; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.length, "nothing is asked again").toBe(asked);
    reviewer.reply = undefined;
    expect((await press(w, taskId)).status, "a clean draw never gets the chance").toBe(409);
    expect(tierReviews(await flowOf(w, taskId))).toEqual([]);
    expect(pullRequest.draft.state).toBe("open");
    w.proof.assertAllCore();
  }, 300_000);

  // OP-MUSTFIX 1225 (review): the stop has a way out even when the answer only QUOTED the shape and found nothing: a teammate's comment, its approved fix, and the new version is reviewed afresh and merges.
  it("a broken answer read as a must-fix is no dead end: asking for changes gets a new version reviewed, and it merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.reply = (purpose) => (purpose === "code_review" ? 'The shape is {"findings": [{"text": "...", "mustFix": true}]}.\n{"findings": []}' : undefined);
    const { taskId, pullRequest } = await build(w, FILES(4));
    expect((await press(w, taskId)).view.message).toBe(GROWTH_WORDS.foundProblems("standard"));
    expect((await retryPress(w, taskId)).status, "Retry is refused").toBe(409);
    reviewer.reply = undefined;
    const landed = await sendBack(w, taskId, pullRequest, "Please change the second value.", "printf 'export const value1 = 9;\\n' > repo/demo/file1.ts");
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(tierReviews(await flowOf(w, taskId)).map((check) => check.detail), "the new version was reviewed").toEqual([`tier_review level=standard head=${landed.commit}`]);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  // OP-MUSTFIX 1225 (review, M1): the list is found by its own key wherever it stands outside a string, and every list is read: a first key before it, or a second list after an empty one, no longer hides the must-fix. Retry is refused,
  // and asking for changes still gets a new version reviewed.
  const SHAPES: Array<[string, string]> = [
    ["an extra key before the list, then the answer cut off", '{"summary": "one thing to fix", "findings": [{"text": "the loop skips the last item", "mustFix": true}, {"te'],
    ["an empty list, then a second list holding the must-fix", '{"findings": []}\nOn a second look: {"findings": [{"text": "the loop skips the last item", "mustFix": true}]}'],
  ];
  for (const [shape, answer] of SHAPES) {
    it(`a broken answer with ${shape}: found problems, Retry refused, and asking for changes gets a new version reviewed and merged`, async () => {
      world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
      const w = world;
      const reviewer = installReviewer(w);
      reviewer.reply = (purpose) => (purpose === "code_review" ? answer : undefined);
      const { taskId, pullRequest } = await build(w, FILES(4));
      expect((await press(w, taskId)).view.message).toBe(GROWTH_WORDS.foundProblems("standard"));
      expect(await offered(w, taskId), "Retry is not offered").toBe(false);
      const asked = reviewer.calls.length;
      const refused = await retryPress(w, taskId);
      expect(refused.status, "Retry is refused").toBe(409);
      expect(String(refused.body)).toContain(GROWTH_WORDS.retryRefused.mustFix);
      expect(reviewer.calls.length, "nothing is asked again").toBe(asked);
      reviewer.reply = undefined;
      const landed = await sendBack(w, taskId, pullRequest, "Please change the second value.", "printf 'export const value1 = 9;\\n' > repo/demo/file1.ts");
      for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
      expect(tierReviews(await flowOf(w, taskId)).map((check) => check.detail), "the new version was reviewed").toEqual([`tier_review level=standard head=${landed.commit}`]);
      expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
      w.proof.assertAllCore();
    }, 400_000);
  }

  it("PARTIAL: when the security review cannot run, the code review that passed on this head is not paid for again; and an answer that cannot be read is booked and never repeated", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.securityDown = true;
    const { taskId, pullRequest } = await build(w, FILES(4));
    expect(reviewer.calls.filter((call) => call.purpose === "code_review"), "the code review ran once and passed").toHaveLength(1);
    expect(tierReviews(await flowOf(w, taskId))).toEqual([]);
    const booked = () => w.harness.db.find((row) => String(row.sk).startsWith("ENTRY#tier-review:")).length;
    const paidFirst = booked();
    expect(paidFirst, "the code review's usage is on the ledger").toBe(1);
    reviewer.securityDown = false;
    reviewer.calls.length = 0;
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose), "only the review that had not run is asked").toEqual(["security_review"]);
    expect(tierReviews(await flowOf(w, taskId))).toHaveLength(1);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("an answer that cannot be read is a paid call: it is booked, asked once, and the task is not left unbooked", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.mode = "unreadable";
    await build(w, FILES(4));
    expect(reviewer.calls.filter((call) => call.purpose === "code_review"), "no second paid call after an answer that could not be read").toHaveLength(1);
    expect(w.harness.db.find((row) => String(row.sk).startsWith("ENTRY#tier-review:")).length, "booked, never at nothing").toBeGreaterThanOrEqual(1);
    w.proof.assertAllCore();
  }, 300_000);

  // OP 1229 (beta: the security review answered, not in the expected JSON, and a person had to press Retry). A quote inside a string breaks the JSON; every finding in it plainly says it need not be fixed.
  const BROKEN = '{"findings": [{"text": "the "max" value is checked twice", "mustFix": false}]}';
  const UNREADABLE = GROWTH_WORDS.why["unreadable"]!;
  const unreadableLines = (w: JourneyWorld) => w.coreLogs.filter((line) => line["event"] === "tier_review.unreadable");

  it("UNREADABLE, then readable: the reviews are asked with the reply format; the answer that did not read is logged without its text, the card says it could not be read, Rovara asks that review again by itself, and the change merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.reply = (purpose) => (purpose === "security_review" ? BROKEN : undefined);
    const { taskId, pullRequest } = await build(w, FILES(4));
    expect(reviewer.calls.map((call) => [call.purpose, call.format]), "both asked once, with the format").toEqual([["code_review", true], ["security_review", true]]);
    expect((await viewOf(w, taskId)).message).toBe(RETRYING("standard", UNREADABLE).words);
    expect(await standingOf(w, taskId)).toEqual(RETRYING("standard", UNREADABLE).standing);
    const marks = await w.harness.runtime.flow.deps.store.query({ pk: reviewerCallsPk(JOURNEY_COMPANY as never, taskId) });
    expect(marks.items.filter((row) => row.sk.startsWith("ASK#")), "its mark went in the commit that put the round on the record").toEqual([]);
    expect(unreadableLines(w)).toHaveLength(1);
    expect(unreadableLines(w)[0]).toMatchObject({ taskId, purpose: "security_review", length: BROKEN.length, misread: "not_json", askAgain: 1, stopped: 0, stopWhy: "none", replyFormat: "sent", parse: "text_after_quote" });
    expect(JSON.stringify(unreadableLines(w)), "never the reply's text").not.toContain("checked twice");
    reviewer.reply = undefined;
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose), "only the review that did not read is asked again").toEqual(["code_review", "security_review", "security_review"]);
    expect(tierReviews(await flowOf(w, taskId)).map((check) => check.detail)).toEqual([`tier_review level=standard head=${pullRequest.commit}`]);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("UNREADABLE three times: it is asked three times and no more, never passes, and the card says in plain words that the answer could not be read; a person's Retry asks again", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.reply = (purpose) => (purpose === "security_review" ? BROKEN : undefined);
    const { taskId, pullRequest } = await build(w, FILES(4));
    for (let pass = 0; pass < 8; pass += 1) await w.runJobs(2500, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose)).toEqual(["code_review", "security_review", "security_review", "security_review"]);
    const words = GROWTH_WORDS.couldNotRun("standard", UNREADABLE);
    expect(words).toContain("the reviewer's answer could not be read");
    const pressed = await press(w, taskId);
    expect({ status: pressed.status, body: pressed.body }).toEqual({ status: 409, body: REFUSED(words) });
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU("The standard reviews' answer could not be read.", GROWTH_WORDS.nextRetry));
    expect(tierReviews(await flowOf(w, taskId))).toEqual([]);
    expect(await offered(w, taskId)).toBe(true);
    reviewer.reply = undefined;
    expect((await retryPress(w, taskId)).status).toBe(200);
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 600_000);

  it("UNREADABLE and it could hold a must-fix (words around the list): it is never asked again by itself, and waits for a person as before", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.reply = (purpose) => (purpose === "security_review" ? 'The token is written to the log, which is serious.\n{"findings": []}' : undefined);
    const { taskId } = await build(w, FILES(4));
    for (let pass = 0; pass < 4; pass += 1) await w.runJobs(2500, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose)).toEqual(["code_review", "security_review"]);
    expect(unreadableLines(w)[0]).toMatchObject({ askAgain: 0, stopped: 1, stopWhy: "start_not_format" });
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.unreadable("standard"), GROWTH_WORDS.nextRetry));
    expect(await offered(w, taskId)).toBe(true);
    w.proof.assertAllCore();
  }, 400_000);

  it("UNREADABLE beside a must-fix: the round found a problem, so nothing is asked again however long it waits, and Retry is refused", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.reply = (purpose) => (purpose === "security_review" ? BROKEN : '{"findings": [{"text": "the loop skips the last item", "mustFix": true}]}');
    const { taskId, pullRequest } = await build(w, FILES(4));
    const attempts = async () => (await flowOf(w, taskId)).quickChecks?.map((check) => check.detail ?? "").filter((detail) => detail.includes("did not run"));
    expect(await attempts()).toEqual([expect.stringContaining("1 must be fixed; did not run (malformed); runs=1; ask=again")]);
    reviewer.reply = undefined;
    for (let pass = 0; pass < 4; pass += 1) await w.runJobs(2500, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose)).toEqual(["code_review", "security_review"]);
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.foundProblems("standard")));
    expect((await retryPress(w, taskId)).status).toBe(409);
    expect((await press(w, taskId)).status).toBe(409);
    expect(pullRequest.draft.state).toBe("open");
    w.proof.assertAllCore();
  }, 400_000);

  it("COLD FORMAT: a call with the reply format that is not answered is asked again plain by the next passes, uses up no run, and the change merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.coldFormat = true;
    const { taskId, pullRequest } = await build(w, FILES(4));
    for (let pass = 0; pass < 4 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) {
      expect((await flowOf(w, taskId)).quickChecks?.some((check) => (check.detail ?? "").includes("did not run")) ?? false, "no run is used up").toBe(false);
      await w.runJobs(61, TIER_PASS_BUDGET_MS);
    }
    expect(reviewer.calls.filter((call) => !call.format).map((call) => call.purpose), "each review is answered once, plain").toEqual(["code_review", "security_review"]);
    expect(reviewer.calls[0], "the first ask carried the format").toMatchObject({ purpose: "code_review", format: true });
    expect(reviewer.calls.filter((call) => call.format).length, "and the format is tried at most once for each").toBeLessThanOrEqual(2);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("OLD GATEWAY: a gateway that does not know the tier_review kind refuses the grant (401): nothing is booked, the review never runs, the person reads could-not-run once the runs are spent, and the change never merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.mode = "old";
    const { taskId, pullRequest } = await build(w, FILES(4));
    for (let pass = 0; pass < 3 && (await viewOf(w, taskId)).message !== GROWTH_WORDS.couldNotRun("standard", WHY_DOWN); pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    const words = GROWTH_WORDS.couldNotRun("standard", WHY_DOWN);
    const pressed = await press(w, taskId);
    expect({ status: pressed.status, body: pressed.body }).toEqual({ status: 409, body: REFUSED(words) });
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.couldNotRun("standard"), GROWTH_WORDS.nextRetry));
    // The gateway's refusal is in the log: its status, and the kind of failure on the pass line (beta 2026-11-30).
    expect(w.coreLogs.filter((line) => line["event"] === "tier_review.call_failed" && line["gatewayStatus"] === 401).length, "the failed call logs the gateway's status").toBeGreaterThan(0);
    expect(w.coreLogs.filter((line) => line["event"] === "tier_checks.done" && line["failure"] === "unavailable").length, "the pass logs the failure kind").toBeGreaterThan(0);
    expect(w.harness.db.find((row) => String(row.sk).startsWith("ENTRY#tier-review:")), "a refused call spent nothing").toHaveLength(0);
    expect(tierReviews(await flowOf(w, taskId))).toEqual([]);
    expect(pullRequest.draft.state).toBe("open");
    w.proof.assertAllCore();
  }, 400_000);

  it("BAR: a grown change can never merge without the higher tier's reviews on the current head, even when this install has no model gateway wired at all: the person is told it could not run, and only the code host's own merge is left", async () => {
    world = await createJourneyWorld();
    const w = world;
    const { taskId, pullRequest } = await build(w, FILES(4));
    expect(w.harness.runtime.flow.deps.tierReviewCall, "no gateway, no reviewer: the hosted root wires none").toBeUndefined();
    const words = GROWTH_WORDS.noReviewer("standard");
    const pressed = await press(w, taskId);
    expect(pressed.view).toEqual({ mayMerge: true, ready: false, message: words, risk: "low" });
    expect({ status: pressed.status, body: pressed.body }).toEqual({ status: 409, body: REFUSED(words) });
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.noReviewer("standard"), GROWTH_WORDS.nextNoReviewer));
    expect(tierReviews(await flowOf(w, taskId))).toEqual([]);
    expect(pullRequest.draft.state).toBe("open");
    w.proof.assertAllCore();
  }, 300_000);

  it("BETA 2026-12-01: a pass that THROWS (the host cannot list the changed files) logs its kind, where it stopped and the error's words; the card says the reviews could not run and why (not 'is running'); the next pass runs them", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    const { taskId, pullRequest } = await build(w, FILES(4));
    expect(tierReviews(await flowOf(w, taskId)).length, "the first head was reviewed").toBe(1);
    // The host cannot list the new head's changed files for the tier pass (a plain Error, as the beta's pass threw).
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called back with the instance's own `this`
    const realFiles = FakeCodeHost.prototype.changedFiles;
    let down = false;
    vi.spyOn(FakeCodeHost.prototype, "changedFiles").mockImplementation(async function (this: FakeCodeHost, ...args: Parameters<typeof realFiles>) {
      // Only the tier pass finds the host down (it runs inside the reviews' own task scope); the push, merge tracking and the description read it as always.
      if (down && tierReviewTask.getStore() !== undefined) throw new Error("the host could not list the changed files");
      return realFiles.apply(this, args);
    });
    reviewer.calls.length = 0;
    // The push itself lands; only the passes that follow find the host down.
    w.harness.world.host.model.addDiscussionComment(pullRequest.draft.id, "priya", "Please add one more file.");
    const card = await reviewRound(w, taskId, criticAnswer("file0.ts"));
    expect((await decide(w, taskId, card, "APPROVE")).status).toBe(200);
    const landed = await landPush(w, await fixUntilPush(w, FILES(5)));
    expect({ update: landed.update.status, result: landed.result.status }, "the core takes the push").toEqual({ update: 200, result: 200 });
    down = true;
    approveHead(w, pullRequest, landed.commit, "12");
    await w.runJobs();
    for (let pass = 0; pass < 4 && !w.coreLogs.some((line) => line["event"] === "tier_checks.unavailable"); pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    const unavailable = w.coreLogs.filter((line) => line["event"] === "tier_checks.unavailable");
    expect(unavailable.length, "the pass logged why it could not run").toBeGreaterThan(0);
    expect(unavailable[0], "its kind, where it stopped and the words (not the bare name)").toMatchObject({ taskId, error: "Error", kind: "error", phase: "read_changes", message: "the host could not list the changed files" });
    expect(reviewer.calls, "no model was asked: the pass stopped before").toEqual([]);
    const words = RETRYING("standard", GROWTH_WORDS.why["read_changes"]);
    const view = await press(w, taskId);
    expect(view.view, "the card says it could not run, and why").toEqual({ mayMerge: true, ready: false, message: words.words, risk: "low" });
    expect(view.view.message, "never 'is running'").not.toBe(GROWTH_WORDS.running("standard"));
    expect(await standingOf(w, taskId)).toEqual(words.standing);
    expect((await flowOf(w, taskId)).quickChecks?.some((check) => (check.detail ?? "").includes(`review level=standard head=${landed.commit} 0 findings, 0 must be fixed; did not run (unavailable); runs=1; why=read_changes`)), "recorded on the head").toBe(true);
    // The host answers again: the next pass runs both reviews on this head and the change can merge.
    down = false;
    for (let pass = 0; pass < 4 && !tierReviews(await flowOf(w, taskId)).some((check) => (check.detail ?? "").includes(landed.commit)); pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose).sort()).toEqual(["code_review", "security_review"]);
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 400_000);

  it("REPLAY (beta 0fc670d2: 813 background reviewer calls in three days): a review record that can never be written is NOT paid for again on every pass: the reviews that ran are kept and used as they were", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    // The write of the review's result (the head's `review level=...` entry in the task's flow record) is refused for good, as a record that keeps failing to write was on the beta.
    w.refuseWrites((request) => request.includes("review level=standard"));
    const { taskId } = await build(w, FILES(4));
    for (let pass = 0; pass < 40; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose).sort(), "paid for ONCE (the two reviews of the head), however many passes failed to write the result").toEqual(["code_review", "security_review"]);
    expect(w.coreLogs.filter((line) => line["event"] === "tier_review.call_limit" && line["taskId"] === taskId), "the count was never needed").toEqual([]);
    expect(w.coreLogs.filter((line) => line["event"] === "tier_checks.unavailable" && line["taskId"] === taskId && line["kind"] === "record_busy").length, "and the passes did fail to write").toBeGreaterThan(0);
    w.proof.assertAllCore();
  }, 600_000);

  it("REPLAY, and the kept answer cannot be written either: the calls are counted before they are made, so the loop stops at the head's cap and the person is told", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    w.refuseWrites((request) => request.includes("review level=standard") || (request.includes("TIER_REVIEW_CALLS") && request.includes("RESULT#")));
    const { taskId } = await build(w, FILES(4));
    for (let pass = 0; pass < 40; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.length, "the replayed loop is bounded by the per-head cap, not by the passes").toBeLessThanOrEqual(REVIEWER_CALLS_PER_HEAD_MAX);
    expect(reviewer.calls.length, "and it did run").toBeGreaterThan(0);
    const stopped = w.coreLogs.filter((line) => line["event"] === "tier_review.call_limit" && line["taskId"] === taskId);
    expect(stopped.length, "the stop is logged with its reason").toBeGreaterThan(0);
    expect(stopped[0], "naming the cap").toMatchObject({ limit: "head", max: REVIEWER_CALLS_PER_HEAD_MAX });
    w.proof.assertAllCore();
  }, 600_000);

  it("TASK-STATE2 (beta 12-12): a review that answers after the pass's own time is kept, never paid for again; the next pass records it from the kept answer", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    // The security review answers 25 s into its pass (the deployed pass has 20 s): from then on the pass's own store refuses every write, as `PassBudgetExhausted` did on the beta.
    let late = true;
    reviewer.onCall = (purpose) => { if (late && purpose === "security_review") { late = false; w.harness.world.clock.advance(25); } };
    const { taskId, pullRequest } = await build(w, FILES(4));
    expect(late, "the late answer happened").toBe(false);
    for (let pass = 0; pass < 6 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(tierReviews(await flowOf(w, taskId)).map((check) => check.detail), "recorded for this head from the kept answer").toEqual([`tier_review level=standard head=${pullRequest.commit}`]);
    expect(reviewer.calls.map((call) => call.purpose).sort(), "paid for once: the late answer was kept, not bought again").toEqual(["code_review", "security_review"]);
    w.proof.assertAllCore();
  }, 600_000);

  it("TIER-RETRY (beta 12-12): the pass ends right after the code review: the code answer is kept, the next pass pays for security only, and the two reviews are paid for exactly twice", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    // The code review answers 25 s into its pass and the function ends there (the deployed pass has 20 s): the security review is not started, and none of the pass's own writes land.
    let late = true;
    reviewer.onCall = (purpose) => { if (late && purpose === "code_review") { late = false; w.harness.world.clock.advance(25); } };
    const { taskId, pullRequest } = await build(w, FILES(4));
    expect(late, "the late code answer happened").toBe(false);
    expect(reviewer.calls.map((call) => call.purpose), "the second review was not started with no time to see it through").toEqual(["code_review"]);
    for (let pass = 0; pass < 6 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(tierReviews(await flowOf(w, taskId)).map((check) => check.detail), "recorded for this head").toEqual([`tier_review level=standard head=${pullRequest.commit}`]);
    expect(reviewer.calls.map((call) => call.purpose), "the code review was reused, never bought again").toEqual(["code_review", "security_review"]);
    expect(w.harness.db.find((row) => String(row.sk).startsWith("ENTRY#tier-review:")), "two paid calls are on the ledger").toHaveLength(2);
    w.proof.assertAllCore();
  }, 600_000);

  it("TIER-RETRY: when the reviews could not run, the page offers Retry the reviews; a press runs them again within the caps, and the change then merges", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    const reviewer = installReviewer(w);
    reviewer.mode = "old";
    const { taskId, pullRequest } = await build(w, FILES(4));
    for (let pass = 0; pass < 3 && (await viewOf(w, taskId)).message !== GROWTH_WORDS.couldNotRun("standard", WHY_DOWN); pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(await standingOf(w, taskId)).toEqual(NEEDS_YOU(GROWTH_WORDS.short.couldNotRun("standard"), GROWTH_WORDS.nextRetry));
    const viewed = async () => ((await w.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { view: { action?: { id: string }; secondary: Array<{ id: string }> } }).view;
    expect([(await viewed()).action?.id, ...(await viewed()).secondary.map((entry) => entry.id)], "Retry is the primary move, Close the secondary").toEqual(["task.retry-reviews", "task.close"]);
    // The reviewer is back; the person presses Retry on the page's own door.
    reviewer.mode = "ok";
    reviewer.calls.length = 0;
    const retry = async () => {
      const revision = ((await w.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { workflow: { revision: number } }).workflow.revision;
      return w.harness.core.coreTasks!.route({ method: "POST", path: `/v1/dev/tasks/${taskId}/actions/task.retry-reviews`, headers: {}, body: JSON.stringify({ requestId: randomUUID(), version: revision }) }, { developerId: MAYA.developerId, sessionId: "core", name: MAYA.name });
    };
    expect(await retry().then((reply) => reply?.statusCode)).toBe(200);
    for (let pass = 0; pass < 6 && tierReviews(await flowOf(w, taskId)).length === 0; pass += 1) await w.runJobs(1300, TIER_PASS_BUDGET_MS);
    expect(reviewer.calls.map((call) => call.purpose), "the reviews ran again, once each").toEqual(["code_review", "security_review"]);
    expect(tierReviews(await flowOf(w, taskId))).toHaveLength(1);
    expect(((await w.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { view: { action?: { id: string } } }).view.action?.id, "nothing is left to retry").not.toBe("task.retry-reviews");
    expect({ status: (await press(w, taskId)).status, state: pullRequest.draft.state }).toEqual({ status: 200, state: "merged" });
    w.proof.assertAllCore();
  }, 600_000);

  it("BETA 2026-12-01: a description update that failed on the pass's request allowance is asked again by a later pass (it used to be logged once and never retried)", async () => {
    world = await createJourneyWorld({ modelGateway: { url: GATEWAY, model: AGENT_MODEL } });
    const w = world;
    installReviewer(w);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called back with the instance's own `this`
    const real = FakeCodeHost.prototype.updateChangeRequest;
    let calls = 0;
    const update = vi.spyOn(FakeCodeHost.prototype, "updateChangeRequest").mockImplementation(async function (this: FakeCodeHost, ...args: Parameters<typeof real>) {
      // The publication's own call is not the one that fails: the first update that carries the checks-and-reviews block (the verified description) is.
      if (String(args[1].body).includes("rovara:checks-and-reviews")) calls += 1;
      if (calls === 1 && String(args[1].body).includes("rovara:checks-and-reviews")) { const stop = new Error("the sweep used its request allowance"); stop.name = "GithubBudgetExhaustedError"; throw stop; }
      return real.apply(this, args);
    });
    const { pullRequest } = await build(w, FILES(1));
    update.mockRestore();
    expect(w.coreLogs.filter((line) => line["event"] === "build_step.description_not_updated" && line["error"] === "GithubBudgetExhaustedError").length, "the first update stopped on the allowance").toBe(1);
    expect(calls, "and a later pass asked again").toBeGreaterThanOrEqual(2);
    expect(pullRequest.draft.body, "the description was written on the retry").toContain("rovara:checks-and-reviews");
    w.proof.assertAllCore();
  }, 300_000);
});
