import { IMPLICIT_COMPANY_ID as T1_COMPANY } from "@agentx/contracts";
import { workspacePartition } from "../../packages/broker/src/core/task-flow/keys.js";
/* eslint-disable @typescript-eslint/no-unsafe-assignment -- rows read back from the store are free-form JSON. */
// The setup agent's stores and rules, on the in-memory document store: the person's commands, the websites a run asks for, the journal, what a proposal's commands become, and the status of a setup check.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SETUP_JOURNAL_TAIL_BYTES, SetupProposalSchema, sanitizeSetupProposal, setupItemsOf, type ProjectCommand, type SetupProposal } from "@agentx/contracts";
import { projectRevisionKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { SETUP_HOST_OPEN_MAX, listHostAsks, refusedCountsOf, requestHostAsk } from "../../packages/broker/src/core/environment/host-ask.js";
import { refuseSetupHost } from "../../packages/broker/src/core/environment/host-refusal.js";
import { readJournalEntry } from "../../packages/broker/src/core/environment/journal.js";
import { FAILED_REASON_MAX, failedStepOf, setupStateOfCheck } from "../../packages/broker/src/core/workspace/task-less-check.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { setupAgentWireOf } from "../../packages/broker/src/core/environment/run-state.js";

const orgId = TEST_COMPANY;
const scope = (taskId = randomUUID()) => ({ orgId, project: "payments", taskId });
const clock = (start = Date.parse("2026-11-10T12:00:00Z")) => { let now = start; return { now: () => now, advance: (ms: number) => { now += ms; } }; };
const OWNER = developerIdOf(testOwnerPrincipal());

const taskRow = (taskId: string, extra: Record<string, unknown> = {}) => ({ pk: `DEVTASK#${taskId}`, sk: "META", entityType: "DEVELOPER_TASK", purpose: "setup_agent", companyId: orgId, project: "payments", developerId: "local-owner", provider: "local-owner", workspaceId: randomUUID(), ...extra });

describe("the websites a setup run asks for", () => {
  const input = (taskId: string, host: string, extra: Record<string, unknown> = {}) => ({ orgId, project: "payments", host, taskId, projectDomains: [] as string[], ...extra });

  it("come only from a running setup run of this company, in the person the broker recorded", async () => {
    const store = new MemoryDocumentStore();
    const table = { store, now: clock().now };
    const taskId = randomUUID();
    expect(await requestHostAsk(table, input(taskId, "deps.exampledeps.dev"))).toEqual({ outcome: "no_run" });
    await store.put({ item: taskRow(taskId) });
    const created = await requestHostAsk(table, input(taskId, "deps.exampledeps.dev", { journalN: 3, from: { path: "package.json", line: 4 } }));
    expect(created).toMatchObject({ outcome: "created", ask: { requestedBy: OWNER, state: "open", host: "deps.exampledeps.dev", journalN: 3 } });
    // A task that is not a setup run, another company's, another project's, an ended run's and a closed run's ask nothing.
    for (const extra of [{ purpose: undefined }, { companyId: "org_zzzzzzzzzzzzzzzzzzzz" }, { project: "other" }, { setupAgentResult: { status: "failed" } }, { closedAt: "2026-11-10T00:00:00Z" }]) {
      const id = randomUUID();
      await store.put({ item: JSON.parse(JSON.stringify(taskRow(id, extra))) });
      expect(await requestHostAsk(table, input(id, "other.exampledeps.dev")), JSON.stringify(extra)).toEqual({ outcome: "no_run" });
    }
  });

  it("are refused without a card by kind, counted per run, or already allowed, or joined, and kept out for a week once refused", async () => {
    const store = new MemoryDocumentStore();
    const time = clock();
    const table = { store, now: time.now };
    const taskId = randomUUID();
    await store.put({ item: taskRow(taskId) });
    expect(await requestHostAsk(table, input(taskId, "pastebin.com"))).toMatchObject({ outcome: "refused", reason: "paste_site" });
    expect(await requestHostAsk(table, input(taskId, "10.0.0.5"))).toMatchObject({ outcome: "refused", reason: "address_literal" });
    expect(await requestHostAsk(table, input(taskId, "abc.ngrok.io"))).toMatchObject({ outcome: "refused", reason: "tunnel" });
    expect(await requestHostAsk(table, input(taskId, "db.internal"))).toMatchObject({ outcome: "refused", reason: "private_name" });
    expect(await refusedCountsOf(table, orgId, "payments", taskId)).toEqual({ paste_site: 1, address_literal: 1, tunnel: 1, private_name: 1 });
    expect(await listHostAsks(table, orgId, "payments", ["open", "approved", "refused"])).toEqual([]);
    expect(await requestHostAsk(table, input(taskId, "github.com"))).toEqual({ outcome: "already_allowed" });
    expect(await requestHostAsk(table, input(taskId, "mine.exampledeps.dev", { projectDomains: ["*.exampledeps.dev"] }))).toEqual({ outcome: "already_allowed" });
    expect(await requestHostAsk(table, input(taskId, "deps.exampledeps.dev"))).toMatchObject({ outcome: "created" });
    expect(await requestHostAsk(table, input(taskId, "DEPS.exampledeps.dev."))).toMatchObject({ outcome: "joined", ask: { joined: 1 } });
    // The owner refused it: it stays refused for a week, then may be asked about again.
    await store.update({ key: { pk: (await listHostAsks(table, orgId, "payments"))[0]!.pk as string, sk: "SETUP_HOST_ASK#deps.exampledeps.dev" }, ops: [{ op: "set", path: ["state"], value: "refused" }, { op: "set", path: ["expiresAt"], value: new Date(time.now() + 7 * 86_400_000).toISOString() }] });
    expect(await requestHostAsk(table, input(taskId, "deps.exampledeps.dev"))).toMatchObject({ outcome: "refused_before" });
    time.advance(8 * 86_400_000);
    expect(await requestHostAsk(table, input(taskId, "deps.exampledeps.dev"))).toMatchObject({ outcome: "created" });
  });

  it("are at most 20 open at once for a project, and a counter that is too high is set right from the asks really open", async () => {
    const store = new MemoryDocumentStore();
    const table = { store, now: clock().now };
    const taskId = randomUUID();
    await store.put({ item: taskRow(taskId) });
    for (let n = 0; n < SETUP_HOST_OPEN_MAX; n += 1) expect((await requestHostAsk(table, input(taskId, `h${String(n)}.exampledeps.dev`))).outcome).toBe("created");
    expect(await requestHostAsk(table, input(taskId, "one-more.exampledeps.dev"))).toEqual({ outcome: "too_many_open" });
    // Some asks went away without being counted down (the store's own expiry): the next ask counts again and goes through.
    const asks = await listHostAsks(table, orgId, "payments");
    for (const ask of asks.slice(0, 5)) await store.delete({ key: { pk: ask.pk as string, sk: ask.sk as string } });
    expect((await requestHostAsk(table, input(taskId, "one-more.exampledeps.dev"))).outcome).toBe("created");
  });

  it.each([
    ["a bracketed address", "[::1]", "address_literal"], ["two colons", "a::b", "address_literal"], ["a host with a port", "example.dev:8080", "not_a_host"], ["a URL", "https://example.dev", "not_a_host"],
    ["a kelvin sign", "K.dev", "not_a_host"], ["an octal address", "0x7f000001", "address_literal"], ["a name that spells an address", "10-0-0-5.exampledeps.dev", "ip_in_name"], ["nip.io", "10.0.0.5.nip.io", "ip_in_name"],
    ["a dynamic-DNS name", "me.ddns.example.net", "tunnel"], ["a link shortener", "bit.ly", "link_shortener"], ["a webhook sink", "abc.webhook.site", "webhook_sink"], ["raw storage", "bucket.s3.amazonaws.com", "raw_storage"],
    ["a function url", "x.lambda-url.us-east-1.on.aws", "raw_storage"], ["a name too long to show whole", `${"a".repeat(60)}.exampledeps.dev`, "too_long"], ["the metadata name", "metadata.goog", "private_name"],
  ])("refuses %s", (_what, host, reason) => {
    expect(refuseSetupHost(host)).toBe(reason);
  });
  it("refuses a name on the company's production deny list", () => {
    expect(refuseSetupHost("db.exampledeps.dev", { accountIds: [], hosts: ["db.exampledeps.dev"], arnPrefixes: [] })).toBe("production");
    expect(refuseSetupHost("web.exampledeps.dev", { accountIds: [], hosts: ["db.exampledeps.dev"], arnPrefixes: [] })).toBeUndefined();
  });
});

describe("the run's journal", () => {
  const entry = (n: number, extra: Record<string, unknown> = {}) => ({ n, source: "agent", command: "npm ci", exitCode: 0, durationMs: 10, timedOut: false, flagged: false, blockedHosts: [], tail: "ok", startedAt: "2026-11-10T12:00:00.000Z", ...extra });

  it("redacts a command and its output again, cuts a long tail from the front, and refuses an entry that does not read", () => {
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const read = readJournalEntry(entry(1, { command: `curl -H "x: ${key}" example.dev\n`, tail: `${"x".repeat(SETUP_JOURNAL_TAIL_BYTES + 50)}end ${key}` }))!;
    expect(read.command).not.toContain(key);
    expect(read.command).not.toContain("\n");
    expect(read.tail).not.toContain(key);
    expect(Buffer.byteLength(read.tail)).toBeLessThanOrEqual(SETUP_JOURNAL_TAIL_BYTES);
    expect(read.tail.endsWith("end [REDACTED]") || read.tail.includes("end ")).toBe(true);
    for (const bad of [null, [], "x", entry(0), entry(401), entry(1, { source: "model" }), entry(1, { exitCode: "no" }), { ...entry(1), extra: true }]) expect(readJournalEntry(bad), JSON.stringify(bad)).toBeUndefined();
  });

});

const proposalOf = (answer: unknown): SetupProposal => {
  const read = sanitizeSetupProposal(answer, { basedOnRevision: 1, repositories: [{ name: "web" }, { name: "api" }] });
  if (!read.ok) throw new Error(read.errors.join("; "));
  return read.proposal;
};
const COMMIT = "a".repeat(40);
const from = (quote = "some quote that is long enough") => [{ kind: "file", repo: "web", path: "package.json", commit: COMMIT, line: 1, quote }];
const definition = { repositories: [{ name: "web", path: "repo/web" }, { name: "api", path: "repo/api" }] };

describe("a command item's recorded time limit (lane F)", () => {
  const timeoutOf = (proposal: SetupProposal, kind: "setup" | "tests") => proposal[kind].map((item) => (item.value as { timeoutSeconds?: number }).timeoutSeconds);
  it("is read as a whole number of seconds, kept between 600 and 3,600, and left out when absent or not a number", () => {
    const proposal = proposalOf({
      setup: [{ repo: "web", commands: ["npm ci"], timeoutSeconds: 30, from: from() }, { repo: "api", commands: ["uv sync"], timeoutSeconds: 1_234.6, from: from() }],
      tests: [{ repo: "web", commands: ["npm test"], timeoutSeconds: 999_999, from: from() }, { repo: "api", commands: ["pytest"], timeoutSeconds: "soon", from: from() }],
    });
    expect(timeoutOf(proposal, "setup")).toEqual([600, 1_235]);
    expect(timeoutOf(proposal, "tests")).toEqual([3_600, undefined]);
    expect(Object.hasOwn(proposal.tests[1]!.value, "timeoutSeconds")).toBe(false);
  });
  it("is the larger one when the model names a repository twice, and survives being read again (the broker reads the worker's copy)", () => {
    const answer = { tests: [{ repo: "web", commands: ["npm test"], timeoutSeconds: 900, from: from() }, { repo: "web", commands: ["npm run e2e"], timeoutSeconds: 2_000, from: from() }] };
    const once = proposalOf(answer);
    expect(timeoutOf(once, "tests")).toEqual([2_000]);
    expect(proposalOf(JSON.parse(JSON.stringify(once)))).toEqual(once);
    expect(SetupProposalSchema.safeParse(once).success).toBe(true);
  });
  it("is optional: a proposal stored before the field existed still reads, byte for byte", () => {
    const stored = proposalOf({ setup: [{ repo: "web", commands: ["npm ci"], from: from() }], tests: [{ repo: "web", commands: ["npm test"], from: from() }] });
    expect(JSON.stringify(stored)).not.toContain("timeoutSeconds");
    expect(SetupProposalSchema.safeParse(stored).success).toBe(true);
    expect(SetupProposalSchema.safeParse({ ...stored, tests: [{ ...stored.tests[0]!, value: { ...stored.tests[0]!.value, timeoutSeconds: 599 } }] }).success).toBe(false);
  });
});

const parseOne = (executable: string, args: string[]): ProjectCommand => ({ cwd: "repo/web", executable, args, timeoutSeconds: 60 });

describe("what a run is given to start from", () => {
  it("is the limits it started with, read again, and the commits the preparation reported", () => {
    expect(setupAgentWireOf(undefined)).toMatchObject({ limits: { commands: 40 } });
    expect(setupAgentWireOf({ setupAgentLimits: { commands: 9_999, sameStepTries: 3, wallClockMin: 45, budgetCents: 400, hostAsks: 5 }, preparedBase: [{ repositoryId: "web", baseCommitSha: COMMIT }] })).toMatchObject({ limits: { commands: 40 }, commits: [{ repository: "web", commit: COMMIT }] });
  });
});

describe("the status of a project's setup check", () => {
  const definitionOf = (revision: number) => ({ revision, setup: [parseOne("npm", ["ci"])], readiness: [parseOne("npm", ["test"])] });
  async function world(status: string, extra: Record<string, unknown> = {}, operations: Array<Record<string, unknown>> = []) {
    const store = new MemoryDocumentStore();
    const workspaceId = randomUUID();
    await store.put({ item: { pk: workspacePartition(T1_COMPANY, workspaceId), companyId: T1_COMPANY, sk: "META", status, ...extra } });
    operations.forEach((operation, index) => void store.put({ item: { pk: workspacePartition(T1_COMPANY, workspaceId), companyId: T1_COMPANY, sk: `OPERATION#${String(index)}`, ...operation } }));
    return { store, workspaceId };
  }
  const now = Date.parse("2026-11-10T12:00:00Z");
  const mark = (workspaceId: string, revision = 3, startedAt = "2026-11-10T11:59:00Z") => ({ workspaceId, revision, startedAt, startedBy: OWNER });

  it("is unchecked with no check, outdated for an older revision, checking, ready, and failed with the step that failed", async () => {
    const deps = (store: MemoryDocumentStore) => ({ store, companyId: T1_COMPANY, now: () => new Date(now) });
    expect(await setupStateOfCheck(deps(new MemoryDocumentStore()), undefined, definitionOf(3))).toEqual({ status: "unchecked" });
    const preparing = await world("PREPARING");
    expect(await setupStateOfCheck(deps(preparing.store), mark(preparing.workspaceId), definitionOf(3))).toMatchObject({ status: "checking" });
    expect(await setupStateOfCheck(deps(preparing.store), mark(preparing.workspaceId, 2), definitionOf(3))).toMatchObject({ status: "outdated", checkedRevision: 2 });
    expect(await setupStateOfCheck(deps(preparing.store), mark(preparing.workspaceId, 3, "2026-11-10T10:00:00Z"), definitionOf(3))).toMatchObject({ status: "failed", failedStep: "setup did not finish" });
    const ready = await world("READY");
    expect(await setupStateOfCheck(deps(ready.store), mark(ready.workspaceId), definitionOf(3))).toMatchObject({ status: "ready" });
    const closed = await world("CLOSED", { closedFrom: "PREPARATION_FAILED" }, [{ kind: "prepare", createdAt: "2026-11-10T11:59:10Z", error: "readiness check 0 (npm test) failed: exit 1" }]);
    expect(await setupStateOfCheck(deps(closed.store), mark(closed.workspaceId), definitionOf(3))).toMatchObject({ status: "failed", failedStep: "test: readiness check 0 (npm test) failed: exit 1" });
    const closedOk = await world("CLOSED", { closedFrom: "READY" });
    expect(await setupStateOfCheck(deps(closedOk.store), mark(closedOk.workspaceId), definitionOf(3))).toMatchObject({ status: "ready" });
    const gone = new MemoryDocumentStore();
    expect(await setupStateOfCheck(deps(gone), mark(randomUUID()), definitionOf(3))).toEqual({ status: "unchecked" });
  });

  it("names a failing step by its stage and the worker's own words (which name the command), and a failure that names neither by its reason alone, redacted", () => {
    expect(failedStepOf("setup step 0 (npm ci) failed")).toBe("setup: setup step 0 (npm ci) failed");
    expect(failedStepOf("readiness check 0 (npm test) failed")).toBe("test: readiness check 0 (npm test) failed");
    expect(failedStepOf("clone failed")).toBe("setup: clone failed");
    expect(failedStepOf("")).toBe("setup");
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    expect(failedStepOf(`clone failed ${key}`)).not.toContain(key);
    expect(failedStepOf(`${"x".repeat(500)}`).length).toBeLessThanOrEqual(FAILED_REASON_MAX);
  });

});

