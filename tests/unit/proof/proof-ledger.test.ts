// ONE-PROOF-PATH-DESIGN-1213, step P1: evidence pack v3 and the ledger. The worker writes `proof-pack.json` (facts); the broker reads it as untrusted input, adds the rows only it can know, completes the ledger against the plan, and a
// planned check that no run took reads "Couldn't check: the check was not run (<reason>)". Nothing here can make a verdict better, and an older worker (no pack) reads "this worker didn't report which checks ran".
import { describe, expect, it } from "vitest";
import {
  COULDNT_RUN_REASONS, COULDNT_RUN_WORDS, LEDGER_VERDICT_WORDS, LedgerRowSchema, PROOF_PACK_ARTIFACT, ProofPackV3Schema, ledgerCouldntCheckLine, ledgerVerdictReasonOf, requirementProofWords,
  type LedgerRow, type PlanDocument, type SignedInUnitRow,
} from "../../../packages/contracts/src/index.js";
import { MemoryDocumentStore } from "../../../packages/broker/src/ports/memory-document-store.js";
import { createDocumentEvidenceBlobStore } from "../../../packages/broker/src/core/proof/evidence-blob-store.js";
import { keepEvidence, loadProofLedger, proofLedgerKey, type KeepEvidenceDeps } from "../../../packages/broker/src/core/proof/evidence-keep.js";
import { completeLedger, couldntRunReasonsOf, ledgerRecordOf, plannedChecksOf, readProofPack, selectedCommandChecksOf } from "../../../packages/broker/src/core/proof/proof-ledger.js";
import { buildProofTable, pageCheckInputOf, promptCheckInputOf, signedInInputOf } from "../../../packages/broker/src/core/proof/proof-table.js";
import { proofLedgerOfTask } from "../../../packages/broker/src/core/build-step/plan-input.js";
import { ledgerPartOf } from "../../../packages/broker/src/core/build-step/ledger-part.js";
import { buildProofPackV3, checksRunFacts, codingRunFacts, saveProofPackV3 } from "../../../packages/worker/src/proof-pack.js";
import { scanTextForTests } from "../../support/evidence-scan.js";

const DIGEST = "c".repeat(64);
const OTHER = "e".repeat(64);
const row = (checkId: string, kind: LedgerRow["kind"], status: LedgerRow["status"], reason?: LedgerRow["reason"]): LedgerRow => ({ checkId, kind, status, ...(reason === undefined ? {} : { reason }) });
const exportButton = { kind: "visible", by: { role: "button", name: "Export CSV" } } as const;
const plan = (over: Partial<PlanDocument> = {}): PlanDocument => ({
  schemaVersion: 1, title: "Export orders", why: [{ text: "People need the data.", author: "Priya" }],
  claims: [{ id: "1", text: 'The orders page has an "Export CSV" button' }, { id: "2", text: "The agent offers a refund when an order is late." }, { id: "3", text: "Admins see an Export CSV button on the orders page." }],
  notChanging: [], risks: [], decisions: [],
  pageChecks: [{ id: "pc1", proves: ["1"], route: "/orders", expect: [exportButton] }],
  signedInChecks: [
    { id: "sc1", proves: ["3"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: { role: "button", name: "Export CSV" } }, { kind: "hidden", by: { text: "Access denied" } }] },
    { id: "sc2", proves: ["3"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: { role: "button", name: "Export CSV" } }] },
  ] as never,
  promptChecks: [{ id: "ai1", role: "proves", proves: ["2"], input: "My order is late", source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund." }] }] as never,
  promptRunner: { command: ["python3", "rovara/prompt_runner.py"] },
  ...over,
});

describe("the ledger's fixed words and rows", () => {
  it("every reason has words, a verdict code and one sentence that starts \"Couldn't check: the check was not run\"", () => {
    for (const reason of COULDNT_RUN_REASONS) {
      expect(COULDNT_RUN_WORDS[reason].length).toBeGreaterThan(5);
      expect(ledgerCouldntCheckLine(reason)).toBe(`Couldn't check: the check was not run (${COULDNT_RUN_WORDS[reason]})`);
      expect(LEDGER_VERDICT_WORDS[ledgerVerdictReasonOf(reason)]).toBe(ledgerCouldntCheckLine(reason));
    }
    expect(ledgerCouldntCheckLine("worker_no_ledger")).toBe("Couldn't check: the check was not run (this worker didn't report which checks ran)");
  });

  it("a row that ran names no reason and a row that could not run names exactly one; the pack is strict", () => {
    expect(LedgerRowSchema.safeParse(row("pc1", "page_check", "ran")).success).toBe(true);
    expect(LedgerRowSchema.safeParse(row("pc1", "page_check", "ran", "stopped")).success).toBe(false);
    expect(LedgerRowSchema.safeParse(row("pc1", "page_check", "couldnt_run")).success).toBe(false);
    expect(LedgerRowSchema.safeParse({ ...row("pc1", "page_check", "couldnt_run", "stopped"), extra: 1 }).success).toBe(false);
    const pack = buildProofPackV3({ candidateDigest: DIGEST, checks: [], browser: { attempted: false }, stopped: false });
    expect(ProofPackV3Schema.safeParse(pack).success).toBe(true);
    expect(ProofPackV3Schema.safeParse({ ...pack, extra: true }).success).toBe(false);
  });
});

describe("the worker's pack", () => {
  const entry = (id: string, after: "passed" | "failed" | "timed_out" | "unknown" | "not_run", output = ""): never => ({ id, label: id, source: "project", before: "passed", after, class: "passing", output, durationMs: 1 }) as never;
  const facts = (over: Record<string, unknown> = {}) => ({ candidateDigest: DIGEST, checks: [entry("readiness:0", "passed", "Tests  12 passed (12)"), entry("readiness:1", "timed_out"), entry("readiness:2", "unknown")], browser: { attempted: false }, stopped: false, ...over });

  it("records every check it was sent as ran or could-not-run with a fixed reason, and the tests-ran count under the check-result name", () => {
    const pack = buildProofPackV3(facts({ pageChecks: ["pc1"], signedIn: { checks: ["sc1"], runnerAvailable: true }, promptChecks: { checks: ["ai1"], attempted: true }, browser: { attempted: true, saved: true } }));
    const byId = new Map(pack.ledger.map((entryRow) => [entryRow.checkId, entryRow]));
    expect(byId.get("readiness:0")).toMatchObject({ status: "ran", testsRan: 12 });
    expect(byId.get("readiness:1")).toMatchObject({ status: "couldnt_run", reason: "timed_out" });
    expect(byId.get("readiness:2")).toMatchObject({ status: "couldnt_run", reason: "command_not_run" });
    expect(byId.get("pc1")).toEqual({ checkId: "pc1", kind: "page_check", status: "ran" });
    expect(byId.get("sc1")).toEqual({ checkId: "sc1", kind: "signed_in_check", status: "ran" });
    expect(byId.get("ai1")).toEqual({ checkId: "ai1", kind: "prompt_check", status: "ran" });
    expect(pack.testsRan).toEqual({ head: 12, base: null, source: "summary_line" });
    expect(pack.weakening).toEqual({ weakenedTestFiles: null, skipRise: null, lostTests: null });
  });

  it("says why a browser check did not run: not attempted, the upload not saved, no clean copy in a coding run, no signed-in runner, a stop", () => {
    const reasonOf = (over: Record<string, unknown>, id: string) => buildProofPackV3(facts({ pageChecks: ["pc1"], signedIn: { checks: ["sc1"], runnerAvailable: true }, ...over }) as never).ledger.find((r) => r.checkId === id)?.reason;
    expect(reasonOf({}, "pc1")).toBe("worker_cannot_run");
    expect(reasonOf({ browser: { attempted: false, notAttempted: "checks_failed" } }, "pc1")).toBe("checks_failed");
    expect(reasonOf({ browser: { attempted: false }, stopped: true }, "pc1")).toBe("stopped");
    expect(reasonOf({ browser: { attempted: true, saved: false } }, "pc1")).toBe("run_not_saved");
    expect(reasonOf({ browser: { attempted: true, saved: true, pageChecksJudged: false } }, "pc1")).toBe("round_not_clean");
    expect(reasonOf({ browser: { attempted: true, saved: true, pageChecksJudged: false } }, "sc1")).toBeUndefined();
    expect(reasonOf({ signedIn: { checks: ["sc1"], runnerAvailable: false }, browser: { attempted: true, saved: true } }, "sc1")).toBe("worker_cannot_run");
  });

  it("saves one file named for the contract, and a sink that fails or a pack that does not fit is a progress line, never a throw", async () => {
    const saved: Array<{ name: string; content: string }> = [];
    await saveProofPackV3(facts(), { sink: async (artifact) => { saved.push(artifact); }, progress: async () => undefined });
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toBe(PROOF_PACK_ARTIFACT);
    expect(ProofPackV3Schema.safeParse(JSON.parse(saved[0]!.content)).success).toBe(true);
    const lines: string[] = [];
    await saveProofPackV3(facts(), { sink: async () => { throw new Error("disk full"); }, progress: async (message) => { lines.push(message); } });
    expect(lines).toHaveLength(1);
    await expect(saveProofPackV3(facts({ candidateDigest: "not a digest" }) as never, { sink: async () => undefined, progress: async () => { throw new Error("gone"); } })).resolves.toBeUndefined();
  });
});

describe("the broker reads the pack as untrusted input", () => {
  const pack = (over: Record<string, unknown> = {}, digest = DIGEST) => JSON.stringify({ schemaVersion: 3, bound: { headDigest: digest }, round: { clean: null }, ledger: [row("pc1", "page_check", "ran")], testsRan: { head: null, base: null, source: "none" }, weakening: { weakenedTestFiles: null, skipRise: null, lostTests: null }, ...over });

  it("is bound to the code: a pack for other code, another version, junk, or one over the cap is no pack", () => {
    expect(readProofPack(pack(), DIGEST)?.rows).toEqual([row("pc1", "page_check", "ran")]);
    expect(readProofPack(pack({}, OTHER), DIGEST)).toBeUndefined();
    expect(readProofPack(pack({ schemaVersion: 2 }), DIGEST)).toBeUndefined();
    expect(readProofPack("not json", DIGEST)).toBeUndefined();
    expect(readProofPack(undefined, DIGEST)).toBeUndefined();
    expect(readProofPack(pack({ padding: "x".repeat(300_000) }), DIGEST)).toBeUndefined();
    expect(readProofPack(pack(), "short")).toBeUndefined();
  });

  it("drops a row it cannot read and keeps the rest; a repeated check keeps its first row; the worker's words never reach a row", () => {
    const read = readProofPack(pack({ ledger: [row("pc1", "page_check", "ran"), { checkId: "pc2", kind: "mystery", status: "ran" }, row("pc1", "page_check", "couldnt_run", "stopped"), { ...row("sc1", "signed_in_check", "couldnt_run", "stopped"), note: "free text" }, row("ai1", "prompt_check", "couldnt_run", "no_ai_source")] }), DIGEST);
    expect(read?.rows).toEqual([row("pc1", "page_check", "ran"), row("ai1", "prompt_check", "couldnt_run", "no_ai_source")]);
  });
});

describe("the ledger the broker keeps and completes", () => {
  const commands = selectedCommandChecksOf({ required: [{ id: "unit" }], optional: [{ id: "lint" }], selectedOptionalIds: ["lint"], proposed: [{ id: "planner-1" }, { id: "planner-2" }], selectedProposedIds: ["planner-1"] } as never);

  it("numbers the selected commands as the worker does: required, the kept proposed ones, the selected optional ones", () => {
    expect(commands).toEqual([{ id: "unit", planner: false }, { id: "planner-1", planner: true }, { id: "lint", planner: false }]);
    expect(selectedCommandChecksOf(undefined)).toEqual([]);
  });

  it("renames a worker's readiness:<n> row to the selected check and its kind; the broker's own row wins; one past the selected checks is dropped", () => {
    const record = ledgerRecordOf({ candidateDigest: DIGEST, commands, brokerRows: [row("pc1", "page_check", "couldnt_run", "capture_off")],
      workerRows: [row("readiness:1", "verified_command", "ran"), row("readiness:9", "verified_command", "ran"), row("pc1", "page_check", "ran"), row("sc1", "signed_in_check", "ran")] });
    expect(record).toEqual({ schemaVersion: 1, candidateDigest: DIGEST, workerReported: true, rows: [row("planner-1", "planner_command", "ran"), row("pc1", "page_check", "couldnt_run", "capture_off"), row("sc1", "signed_in_check", "ran")] });
    expect(ledgerRecordOf({ candidateDigest: DIGEST, commands, brokerRows: [], workerRows: undefined }).workerReported).toBe(false);
  });

  it("completes against the plan: a planned check with no row says why (an older worker, a pack that omits it, an install that keeps no evidence); a row that exists is kept", () => {
    const planned = plannedChecksOf(plan());
    expect(planned.map((check) => `${check.kind}:${check.checkId}`)).toEqual(["page_check:pc1", "signed_in_check:sc1", "signed_in_check:sc2", "prompt_check:ai1"]);
    const reasons = (rows: readonly LedgerRow[]) => [...couldntRunReasonsOf(rows)].map(([id, reason]) => `${id}=${reason}`);
    // An older worker: a record that says the worker reported none.
    expect(reasons(completeLedger(planned, { workerReported: false, rows: [] }))).toEqual(["pc1=worker_no_ledger", "sc1=worker_no_ledger", "sc2=worker_no_ledger", "ai1=worker_no_ledger"]);
    // No record at all with the capture on: the same words.
    expect(reasons(completeLedger(planned, undefined))).toEqual(["pc1=worker_no_ledger", "sc1=worker_no_ledger", "sc2=worker_no_ledger", "ai1=worker_no_ledger"]);
    // No record and no evidence kept on this install.
    expect(reasons(completeLedger(planned, undefined, { captureOff: true }))).toEqual(["pc1=capture_off", "sc1=capture_off", "sc2=capture_off", "ai1=capture_off"]);
    // A worker that wrote a pack and named only two checks.
    const partial = completeLedger(planned, { workerReported: true, rows: [row("pc1", "page_check", "ran"), row("ai1", "prompt_check", "couldnt_run", "stopped")] });
    expect(partial.map((entry) => `${entry.checkId}:${entry.status}:${entry.reason ?? "-"}`)).toEqual(["pc1:ran:-", "sc1:couldnt_run:not_reported", "sc2:couldnt_run:not_reported", "ai1:couldnt_run:stopped"]);
    expect(plannedChecksOf(undefined)).toEqual([]);
  });
});

describe("the keeper stores the ledger beside the pack", () => {
  const TASK = { ownerKey: "owner-1", workspaceId: "ws-1", taskId: "task-1" };
  const OP = "op-1";
  const PREFIX = `private/${TASK.ownerKey}/${TASK.workspaceId}/${OP}/`;
  function world(packText: string | undefined, where = PREFIX) {
    const documents = new MemoryDocumentStore();
    const blobs = createDocumentEvidenceBlobStore(documents, { companyId: "org_00000000000000000000" });
    const actions: KeepEvidenceDeps["actions"] = {
      async artifacts() { return packText === undefined ? [] : [{ name: PROOF_PACK_ARTIFACT, objectKey: `${where}${PROOF_PACK_ARTIFACT}` }]; },
      async readArtifact(key, max) { return key === `${where}${PROOF_PACK_ARTIFACT}` && packText !== undefined ? packText.slice(0, max) : ""; },
    };
    const deps: KeepEvidenceDeps = { scan: scanTextForTests, actions, store: { blobs } };
    return { deps, blobs };
  }
  const input = (over: Record<string, unknown> = {}) => ({ orgId: "org-a", task: TASK, operationId: OP, candidateDigest: DIGEST, checks: [], ledger: { rows: [], commands: [{ id: "unit", planner: false }] }, ...over });
  const worker = JSON.stringify({ schemaVersion: 3, bound: { headDigest: DIGEST }, round: { clean: null }, ledger: [row("readiness:0", "verified_command", "ran"), row("pc1", "page_check", "ran")], testsRan: { head: null, base: null, source: "none" }, weakening: { weakenedTestFiles: null, skipRise: null, lostTests: null } });

  it("keeps the worker's rows under the broker's, read back for exactly this code and no other", async () => {
    const w = world(worker);
    await keepEvidence(w.deps, input({ ledger: { rows: [row("sc1", "signed_in_check", "couldnt_run", "no_recipe")], commands: [{ id: "unit", planner: false }] } }));
    const kept = await loadProofLedger(w.blobs, TASK, DIGEST);
    expect(kept).toEqual({ schemaVersion: 1, candidateDigest: DIGEST, workerReported: true, rows: [row("unit", "verified_command", "ran"), row("pc1", "page_check", "ran"), row("sc1", "signed_in_check", "couldnt_run", "no_recipe")] });
    expect(proofLedgerKey(TASK, DIGEST)).toBe(`private/owner-1/ws-1/evidence-pack/task-1/${DIGEST}.ledger.json`);
    expect(await loadProofLedger(w.blobs, TASK, OTHER)).toBeUndefined();
    expect(await loadProofLedger(w.blobs, { ...TASK, taskId: "task-2" }, DIGEST)).toBeUndefined();
    expect(await loadProofLedger(w.blobs, TASK, undefined)).toBeUndefined();
  });

  it("an older worker that wrote no pack, a pack for other code and a pack outside the operation's own prefix all keep a ledger that says the worker reported none", async () => {
    for (const w of [world(undefined), world(worker.replaceAll(DIGEST, OTHER)), world(worker, "private/someone-else/ws-1/op-1/")]) {
      await keepEvidence(w.deps, input({ ledger: { rows: [row("pc1", "page_check", "couldnt_run", "capture_off")], commands: [] } }));
      expect(await loadProofLedger(w.blobs, TASK, DIGEST)).toEqual({ schemaVersion: 1, candidateDigest: DIGEST, workerReported: false, rows: [row("pc1", "page_check", "couldnt_run", "capture_off")] });
    }
  });

  it("keeps no ledger when the caller gave none (the pack's own behaviour is unchanged), and a stored ledger that is not exactly what the keeper writes reads as none", async () => {
    const w = world(worker);
    await keepEvidence(w.deps, input({ ledger: undefined }));
    expect(await loadProofLedger(w.blobs, TASK, DIGEST)).toBeUndefined();
    await w.blobs.put(proofLedgerKey(TASK, DIGEST), Buffer.from(JSON.stringify({ schemaVersion: 1, candidateDigest: OTHER, workerReported: true, rows: [] }), "utf8"), { contentType: "application/json", metadata: {}, retention: "evidence-std" });
    expect(await loadProofLedger(w.blobs, TASK, DIGEST)).toBeUndefined();
  });
});

describe("a planned check that no run took reads the ledger's reason and nothing gets better", () => {
  const reasons = (...rows: LedgerRow[]) => couldntRunReasonsOf(rows);
  const signedRow = (status: "ran"): SignedInUnitRow => ({ claimId: "3", status } as never);

  it("page check: no results read 'the check was not run (reason)'; results the run did keep are read as they were", () => {
    const withLedger = pageCheckInputOf(plan(), undefined, undefined, reasons(row("pc1", "page_check", "couldnt_run", "capture_off")));
    expect(withLedger.pageChecks?.[0]).toMatchObject({ claimId: "1", result: "could_not_check", reason: "ledger_capture_off" });
    expect(requirementProofWords({ kind: "page", reason: withLedger.pageChecks![0]!.reason, review: undefined })).toBe("Couldn't check: the check was not run (this install does not keep run evidence)");
    // The browser run's own fixed reason still wins, and a check with a result is untouched.
    expect(pageCheckInputOf(plan(), undefined, "app_not_started", reasons(row("pc1", "page_check", "couldnt_run", "capture_off"))).pageChecks?.[0]?.reason).toBe("app_not_started");
    const kept = pageCheckInputOf(plan(), [{ id: "pc1.1", before: "fail", after: "pass" }], undefined, reasons(row("pc1", "page_check", "couldnt_run", "capture_off")));
    expect(kept).toEqual(pageCheckInputOf(plan(), [{ id: "pc1.1", before: "fail", after: "pass" }]));
    expect(kept.pageChecks?.[0]).toMatchObject({ result: "proven" });
    // A check the ledger says RAN, with no result, is not given a reason it does not have.
    expect(pageCheckInputOf(plan(), undefined, undefined, reasons(row("pc1", "page_check", "ran"))).pageChecks?.[0]?.reason).toBe("candidate_not_run");
  });

  it("signed-in check: a requirement with no row says why; a row the run kept is read as before", () => {
    const said = signedInInputOf(plan(), undefined, reasons(row("sc1", "signed_in_check", "couldnt_run", "no_recipe")));
    expect(said.signedIn?.[0]).toMatchObject({ claimId: "3", result: "could_not_check", reason: "ledger_no_recipe" });
    expect(signedInInputOf(plan(), undefined).signedIn?.[0]?.reason).toBe("no_verdict");
    const rows = [{ claimId: "3", status: "not_run", reason: "sign_in_failed" }] as never;
    expect(signedInInputOf(plan(), rows, reasons(row("sc1", "signed_in_check", "couldnt_run", "no_recipe"))).signedIn?.[0]?.reason).toBe("sign_in_failed");
    void signedRow;
  });

  it("AI behaviour check: no artifact says why; a saved artifact keeps its own reading", () => {
    const said = promptCheckInputOf(plan(), undefined, reasons(row("ai1", "prompt_check", "couldnt_run", "stopped")));
    expect(said.promptChecks?.[0]).toMatchObject({ claimId: "2", result: "could_not_check", reason: "ledger_stopped" });
    expect(promptCheckInputOf(plan(), undefined).promptChecks?.[0]?.reason).toBe("not_run");
  });

  it("the proof table's requirement row says it, as not tested (never proven), and the evidence line carries the same words", () => {
    const p = plan();
    const table = buildProofTable({ plan: p, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined,
      ...pageCheckInputOf(p, undefined, undefined, reasons(row("pc1", "page_check", "couldnt_run", "no_recipe"))) });
    const rowOf = table.rows.find((candidate) => candidate.claimId === "1")!;
    expect(rowOf.result).toBe("not_tested");
    expect(rowOf.evidence).toMatchObject([{ kind: "page_check", state: "not_checked", label: "Browser check (signed out): the check was not run (no start command or pages are set for this project)" }]);
  });
});

describe("the broker's reads at proof time", () => {
  const task = { taskId: "t1" } as never;
  const approved = (over: Partial<PlanDocument> = {}) => ({ structured: plan(over) }) as never;

  it("completes the plan's ledger from the kept record, from none, and for an install that keeps no evidence; a plan with none of these checks has no ledger", async () => {
    const kept = { schemaVersion: 1 as const, candidateDigest: DIGEST, workerReported: true, rows: [row("pc1", "page_check", "ran")] };
    const withSeam = await proofLedgerOfTask({ keepEvidence: (async () => undefined), browserEvidence: { ledgerOf: async () => kept } as never }, task, DIGEST, approved());
    expect(withSeam?.map((entry) => `${entry.checkId}:${entry.reason ?? entry.status}`)).toEqual(["pc1:ran", "sc1:not_reported", "sc2:not_reported", "ai1:not_reported"]);
    const none = await proofLedgerOfTask({ keepEvidence: (async () => undefined), browserEvidence: { ledgerOf: async () => undefined } as never }, task, DIGEST, approved());
    expect(none?.every((entry) => entry.reason === "worker_no_ledger")).toBe(true);
    const off = await proofLedgerOfTask({}, task, DIGEST, approved());
    expect(off?.every((entry) => entry.reason === "capture_off")).toBe(true);
    const broken = await proofLedgerOfTask({ keepEvidence: (async () => undefined), browserEvidence: { ledgerOf: async () => { throw new Error("store down"); } } as never }, task, DIGEST, approved());
    expect(broken?.every((entry) => entry.reason === "worker_no_ledger")).toBe(true);
    expect(await proofLedgerOfTask({}, task, DIGEST, approved({ pageChecks: undefined, signedInChecks: undefined, promptChecks: undefined }))).toBeUndefined();
    expect(await proofLedgerOfTask({}, task, DIGEST, undefined)).toBeUndefined();
  });

  it("the run's ledger input is the selected commands in the worker's order, and no rows when nothing planned was withheld", async () => {
    const workflow = { artifacts: [], decisions: [], checkPolicy: { required: [{ id: "unit" }], optional: [], selectedOptionalIds: [], proposed: [{ id: "p1" }] } } as never;
    const { ledger } = await ledgerPartOf({ keepEvidence: (async () => undefined) }, task, workflow, { dispatch: { payload: {} } } as never);
    expect(ledger).toEqual({ rows: [], commands: [{ id: "unit", planner: false }, { id: "p1", planner: true }] });
  });
});

describe("the facts each of today's two paths hands the pack", () => {
  const entries = [{ id: "readiness:0", after: "passed", output: "", source: "project" }] as never;

  it("a verification run: what it was sent (page, signed-in, AI behaviour ids), whether the browser step ran, and whether this worker has a signed-in runner", () => {
    const payload = { browserEvidencePageChecks: [{ id: "pc1" }], browserEvidenceSignedIn: { checks: [{ id: "sc1" }, { id: "sc2" }] }, promptChecks: { checks: [{ id: "ai1" }] } };
    const facts = checksRunFacts({ candidateDigest: DIGEST, entries, stopped: false, browserSaved: true, signedInRunners: [undefined, () => undefined], payload });
    expect(facts).toMatchObject({ pageChecks: ["pc1"], signedIn: { checks: ["sc1", "sc2"], runnerAvailable: true }, promptChecks: { checks: ["ai1"], attempted: true }, browser: { attempted: true, saved: true } });
    const none = checksRunFacts({ candidateDigest: DIGEST, entries, stopped: true, browserSaved: undefined, signedInRunners: [undefined, undefined], payload: { promptChecks: {} } });
    expect(none).toMatchObject({ signedIn: undefined, promptChecks: undefined, browser: { attempted: false }, stopped: true });
    expect(buildProofPackV3(checksRunFacts({ candidateDigest: DIGEST, entries, stopped: false, browserSaved: true, signedInRunners: [undefined, undefined], payload }) as never).ledger.find((r) => r.checkId === "sc1")).toMatchObject({ status: "couldnt_run", reason: "worker_cannot_run" });
  });

  it("a coding run: bound to its candidate, a regression is why the browser step did not run, and a run with no candidate writes no pack", () => {
    const candidate = [{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }] as never;
    const regression = codingRunFacts({ candidate, checks: { status: "regression", checks: entries }, stopped: false, browserOutcome: undefined, pageCheckIds: ["pc1"] });
    expect(regression?.candidateDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(buildProofPackV3(regression!).ledger.find((r) => r.checkId === "pc1")).toMatchObject({ status: "couldnt_run", reason: "checks_failed" });
    const notClean = codingRunFacts({ candidate, checks: { status: "verified", checks: entries }, stopped: false, browserOutcome: { saved: true, pageChecksJudged: false }, pageCheckIds: ["pc1"] });
    expect(buildProofPackV3(notClean!).ledger.find((r) => r.checkId === "pc1")).toMatchObject({ status: "couldnt_run", reason: "round_not_clean" });
    expect(buildProofPackV3(notClean!).round).toEqual({ clean: false, reason: "round_not_clean" });
    expect(codingRunFacts({ candidate: undefined, checks: { status: "verified", checks: entries }, stopped: false, browserOutcome: undefined, pageCheckIds: undefined })).toBeUndefined();
  });

  it("a coding run keeps why its clean re-run did not give the comparison in round.cleanRerunNote (bounded, strict schema); it changes no row and never `clean`", () => {
    const candidate = [{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }] as never;
    const note = "Rovara could not compare the new tests with the original code on a clean copy (the check \"npm run test\" did not pass on a clean copy (it did not run: the offline npm install failed)), so it compared them in the agent's own workspace.";
    const withNote = codingRunFacts({ candidate, checks: { status: "verified", checks: entries }, stopped: false, browserOutcome: { saved: true }, pageCheckIds: ["pc1"], cleanRerunNote: note });
    const without = codingRunFacts({ candidate, checks: { status: "verified", checks: entries }, stopped: false, browserOutcome: { saved: true }, pageCheckIds: ["pc1"] });
    const pack = buildProofPackV3(withNote!);
    expect(pack.round).toEqual({ clean: null, cleanRerunNote: note });
    expect(ProofPackV3Schema.safeParse(pack).success).toBe(true);
    expect(buildProofPackV3(without!).round).toEqual({ clean: null });
    expect(pack.ledger).toEqual(buildProofPackV3(without!).ledger);
    // Too long a note is cut to what the schema allows, never refused.
    const long = buildProofPackV3(codingRunFacts({ candidate, checks: { status: "verified", checks: entries }, stopped: false, browserOutcome: { saved: true }, pageCheckIds: [], cleanRerunNote: "x".repeat(2000) })!);
    expect(long.round.cleanRerunNote).toHaveLength(600);
    expect(ProofPackV3Schema.safeParse(long).success).toBe(true);
    // The broker's reader reads the same pack and takes `clean` only.
    const read = readProofPack(JSON.stringify(pack), pack.bound.headDigest);
    expect(read).toBeDefined();
    expect(read?.roundClean).toBeUndefined();
  });

  it("saves nothing for no facts", async () => {
    const saved: unknown[] = [];
    await saveProofPackV3(undefined, { sink: async (artifact) => { saved.push(artifact); }, progress: async () => undefined });
    expect(saved).toEqual([]);
  });
});
