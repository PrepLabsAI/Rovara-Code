// H-HARNESS (FABLE-FIX-DESIGN-1207 section 6 items 1, 2, 3 and 5): the repository holds the harness lints' baseline; each lint finds what it is meant to find; the captured fixtures are real and
// read by the real code; the capture tool redacts and keeps the shape; the shared state goldens read as task reads.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROUTES } from "@preplabsai/rovara-code-api";
import {
  capturedBoundaryProblems, compareToBaseline, countHandmadePayloads, countLayoutOffWithoutDecision, countSeamMocks, discoverBoundaryFiles, harnessProblems, isBoundaryFile, isJourneyFile, readBaseline,
  readManifest, scanRepository, shrunkBaseline, type CapturedManifest, type HarnessScan,
} from "../../scripts/settings-lints-harness.js";
import { captureFixture, parseCaptureArgs, redactDelivery, redactText } from "../../scripts/capture-fixture.js";
import { CAPTURED_READERS } from "../support/captured-readers.js";
import { REPOSITORY_ROOT, capturedFiles, capturedManifest } from "../support/captured.js";
import { stateGolden, stateGoldenNames } from "../support/state-goldens.js";

const root = REPOSITORY_ROOT;

describe("the harness lints hold today's baseline (H-HARNESS)", () => {
  it("finds no new boundary without a captured fixture, hand-made provider payload, stubbed seam call or undecided legacy assertion", () => {
    expect(harnessProblems(root).problems).toEqual([]);
  });

  it("has a baseline no lower than today's scan: it only shrinks, and a lower count in the scan is fine", () => {
    const scan = scanRepository(root);
    const baseline = readBaseline(root);
    const shrunk = shrunkBaseline(scan, baseline, discoverBoundaryFiles(root), readManifest(root));
    for (const lint of ["handmadePayload", "seamMock", "layoutOff"] as const) {
      for (const [file, count] of Object.entries(scan[lint])) expect(count, `${lint} ${file}`).toBeLessThanOrEqual(baseline[lint][file] ?? 0);
      for (const [file, count] of Object.entries(shrunk[lint])) expect(count, `${lint} ${file} (shrunk)`).toBeLessThanOrEqual(baseline[lint][file] ?? 0);
    }
  });

  it("lists the boundary files that still wait for a captured delivery, each with a reason to be captured, none exempt by accident", () => {
    const baseline = readBaseline(root);
    const manifest = readManifest(root);
    expect(baseline.awaitingCapture.length).toBeGreaterThan(0);
    for (const file of baseline.awaitingCapture) {
      expect(discoverBoundaryFiles(root), file).toContain(file);
      expect(file in manifest.notProviderBodies, `${file} is exempt and waiting`).toBe(false);
    }
  });
});

describe("the captured fixtures", () => {
  const manifest = capturedManifest();

  it("exist, are marked captured with a source, a day and a redaction note, and parse", () => {
    expect(manifest.fixtures.length).toBeGreaterThan(0);
    for (const fixture of manifest.fixtures) {
      expect(fixture.kind, fixture.id).toBe("captured");
      expect(fixture.source.length, `${fixture.id} source`).toBeGreaterThan(20);
      expect(fixture.capturedAt, fixture.id).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      const files = capturedFiles(fixture);
      expect(files.length, fixture.id).toBeGreaterThan(0);
      for (const file of files.filter((name) => name.endsWith(".json"))) expect((): unknown => JSON.parse(readFileSync(file, "utf8")), file).not.toThrow();
    }
  });

  it("are read by their boundary's real reader, which accepts every one", () => {
    for (const [file, entry] of Object.entries(manifest.boundaries)) {
      const reader = CAPTURED_READERS[entry.reader];
      expect(reader, `${file}: reader ${entry.reader}`).toBeDefined();
      for (const id of entry.fixtures) {
        const fixture = manifest.fixtures.find((candidate) => candidate.id === id)!;
        for (const path of capturedFiles(fixture)) {
          const result = reader!(JSON.parse(readFileSync(path, "utf8")), fixture);
          expect(result.accepted, `${file}: ${id} (${result.detail})`).toBe(true);
        }
      }
    }
  });
});

describe("the readers run the real code (plumbing, on bodies written by hand only to prove the wiring)", () => {
  // These bodies are NOT captured and prove nothing about a provider's real shape: they show that a reader reaches the real function and tells accepted from dropped, so the first real fixture needs no more.
  const fixture = (readerArgs: Record<string, string>) => ({ id: "plumbing", path: "", provider: "x", kind: "captured" as const, source: "wiring", capturedAt: "2026-12-07", redaction: "none", readerArgs });

  it("slack-message accepts a mention of the bot and drops one that is not", () => {
    const mention = { team_id: "T0000000001", event_id: "Ev0000000001", event: { type: "app_mention", user: "U0000000002", text: "<@U0000000009> hi", ts: "1700000000.000001", channel: "C0000000003", user_team: "T0000000001" } };
    expect(CAPTURED_READERS["slack-message"]!(mention, fixture({ botUserId: "U0000000009" })).accepted).toBe(true);
    expect(CAPTURED_READERS["slack-message"]!({ team_id: "T1", event_id: "E1", event: { type: "message" } }, fixture({ botUserId: "U0000000009" })).accepted).toBe(false);
  });

  it("linear-issue-created accepts an issue of the hook's team and drops another team's", () => {
    const issue = { type: "Issue", action: "create", organizationId: "org-1", webhookTimestamp: 1_700_000_000_000, data: { id: "issue-1", identifier: "TST-1", teamId: "team-1" } };
    expect(CAPTURED_READERS["linear-issue-created"]!(issue, fixture({ organizationId: "org-1", teamId: "team-1" })).accepted).toBe(true);
    expect(CAPTURED_READERS["linear-issue-created"]!(issue, fixture({ organizationId: "org-1", teamId: "team-2" })).accepted).toBe(false);
  });

  it("names what it needs when a fixture lacks a reader argument", () => {
    expect(() => CAPTURED_READERS["slack-message"]!({}, fixture({}))).toThrow("needs readerArgs.botUserId");
    expect(Object.keys(CAPTURED_READERS).sort()).toEqual(["github-neutral-events", "linear-issue-created", "slack-message"]);
  });
});

/** A throwaway repository tree: files by path. */
function tree(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), "harness-lint-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
  return directory;
}

describe("the boundary lint", () => {
  const schema = "const Body = z.object({ id: z.string() });\nexport const read = (raw: string) => Body.safeParse(JSON.parse(raw));\n";
  const captured = { id: "x-1", path: "tests/fixtures/captured/x/x-1.json", provider: "x", kind: "captured", source: "a real delivery from the test app", capturedAt: "2026-12-07", redaction: "redacted by the tool" } as const;
  const manifestOf = (parts: Partial<CapturedManifest>): CapturedManifest => ({ fixtures: [], boundaries: {}, notProviderBodies: {}, ...parts });

  it("finds a file that reads a provider's body with a schema, and nothing else", () => {
    expect(isBoundaryFile("packages/broker/src/aws/new-webhook.ts", schema)).toBe(true);
    expect(isBoundaryFile("packages/broker/src/aws/new-webhook.ts", "export const x = 1;\n")).toBe(false);
    expect(isBoundaryFile("packages/broker/src/aws/helper.ts", schema)).toBe(false);
    expect(isBoundaryFile("tests/aws/new-webhook.ts", schema)).toBe(false);
  });

  it("fails a new boundary file with no captured fixture, and tells the person what to do", () => {
    const dir = tree({});
    const problems = capturedBoundaryProblems(dir, ["packages/broker/src/aws/new-webhook.ts"], manifestOf({}), []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("capture one real delivery");
  });

  it("passes a boundary with a captured fixture, an exempt one with a reason, and one still awaiting capture", () => {
    const dir = tree({ "packages/broker/src/aws/a-webhook.ts": schema, "tests/fixtures/captured/x/x-1.json": "{}" });
    const manifest = manifestOf({ fixtures: [captured], boundaries: { "packages/broker/src/aws/a-webhook.ts": { reader: "slack-message", fixtures: ["x-1"] } }, notProviderBodies: { "packages/broker/src/aws/b-intake.ts": "Rovara's own web intake; no provider sends it." } });
    expect(capturedBoundaryProblems(dir, ["packages/broker/src/aws/a-webhook.ts", "packages/broker/src/aws/b-intake.ts", "packages/broker/src/aws/c-events.ts"], manifest, ["packages/broker/src/aws/c-events.ts"])).toEqual([]);
  });

  it("does not accept a documented example as the captured one", () => {
    const dir = tree({ "tests/fixtures/captured/x/x-1.json": "{}", "packages/broker/src/aws/a-webhook.ts": schema });
    const manifest = manifestOf({ fixtures: [{ ...captured, kind: "documented" }], boundaries: { "packages/broker/src/aws/a-webhook.ts": { reader: "slack-message", fixtures: ["x-1"] } } });
    expect(capturedBoundaryProblems(dir, ["packages/broker/src/aws/a-webhook.ts"], manifest, []).join("\n")).toContain("no captured fixture");
  });

  it("fails a captured fixture whose file is missing, a waiting file that now has fixtures, and an exemption with no reason", () => {
    const dir = tree({ "packages/broker/src/aws/a-webhook.ts": schema });
    const manifest = manifestOf({ fixtures: [captured], boundaries: { "packages/broker/src/aws/a-webhook.ts": { reader: "slack-message", fixtures: ["x-1"] } }, notProviderBodies: { "packages/broker/src/aws/b-intake.ts": "n/a" } });
    const text = capturedBoundaryProblems(dir, ["packages/broker/src/aws/a-webhook.ts"], manifest, ["packages/broker/src/aws/a-webhook.ts"]).join("\n");
    expect(text).toContain("does not exist");
    expect(text).toContain("remove it from awaitingCapture");
    expect(text).toContain("say in a sentence why");
  });
});

describe("the hand-made payload, seam mock and layout lints", () => {
  it("counts a hand-made provider payload and not one next to a captured fixture", () => {
    const text = 'const body = { type: "event_callback", event: { type: "app_mention" } };';
    expect(countHandmadePayloads(text)).toBe(2);
    expect(countHandmadePayloads(`import { capturedJson } from "../support/captured.js";\n${text}`)).toBe(0);
    expect(countHandmadePayloads('const x = "no provider here";')).toBe(0);
    // A signature header on a request to Rovara's own core-host is not a hand-made Slack delivery; beside a Slack event body it is.
    const header = 'const slackHeaders = { "x-slack-signature": "v0=abc", "x-rovara-surface": "slack" };';
    expect(countHandmadePayloads(header)).toBe(0);
    expect(countHandmadePayloads(`${header}\nconst body = { type: "event_callback" };`)).toBe(2);
  });

  it("counts a stubbed seam call in each of the forms a test stubs one, and not a call to it", () => {
    expect(countSeamMocks("api: () => ({ ensureWorkspace: async () => workspace })")).toBe(1);
    expect(countSeamMocks("api: () => ({ ensureWorkspace: vi.fn(), prepareWorkspace: vi.fn() })")).toBe(2);
    expect(countSeamMocks("const ensureWorkspace = vi.fn();")).toBe(1);
    expect(countSeamMocks("await api.ensureWorkspace(requestId); expect(h.ensureWorkspace).not.toHaveBeenCalled();")).toBe(0);
    expect(isJourneyFile("tests/journeys/slack-start.test.ts")).toBe(true);
    expect(isJourneyFile("tests/integration/slack-journey-legacy.test.ts")).toBe(true);
    expect(isJourneyFile("tests/integration/slack-service.test.ts")).toBe(false);
  });

  it("fails a journey test that stubs a seam call even when it is in no baseline, and a count above the baseline anywhere", () => {
    const zero: Pick<HarnessScan, "handmadePayload" | "seamMock" | "layoutOff"> = { handmadePayload: {}, seamMock: {}, layoutOff: {} };
    const journey = compareToBaseline({ ...zero, seamMock: { "tests/journeys/a.test.ts": 1 } }, { ...zero, seamMock: { "tests/journeys/a.test.ts": 1 } });
    expect(journey.raised.join("\n")).toContain("journey test");
    const more = compareToBaseline({ ...zero, seamMock: { "tests/unit/b.test.ts": 3 } }, { ...zero, seamMock: { "tests/unit/b.test.ts": 2 } });
    expect(more.raised.join("\n")).toContain("real handler");
    expect(compareToBaseline({ ...zero, seamMock: { "tests/unit/b.test.ts": 1 } }, { ...zero, seamMock: { "tests/unit/b.test.ts": 2 } })).toEqual({ raised: [], lowered: [expect.stringContaining("down to 1")] });
  });

  it("flags an assertion that a feature is off on the legacy layout unless a decision is named beside it", () => {
    const bare = 'expect(JSON.stringify(statementsOf(legacy, role))).not.toContain("SHARED_TASK#");';
    expect(countLayoutOffWithoutDecision(bare)).toBe(1);
    expect(countLayoutOffWithoutDecision(`// No shared tasks in the legacy deployment, so nothing reads them.\n${bare}`)).toBe(1);
    expect(countLayoutOffWithoutDecision(`// DEC 254zk: no shared tasks on a legacy install.\n${bare}`)).toBe(0);
    expect(countLayoutOffWithoutDecision(`// Spec 064 keeps the registry off on a legacy install.\nexpect(legacy.Parameters.ChannelAdapters).toMatchObject({ Default: "disabled" });`)).toBe(0);
    expect(countLayoutOffWithoutDecision('expect(named.Parameters.ChannelAdapters).toMatchObject({ Default: "disabled" });')).toBe(0);
  });
});

describe("the capture tool", () => {
  it("keeps the shape: nulls, numbers and absent members stay as they are", () => {
    const { body } = redactDelivery({ agentSession: { id: "abc", issueId: null, issue: null }, agentActivity: null, count: 3, flag: true, list: [null, 1] });
    expect(body).toEqual({ agentSession: { id: "abc", issueId: null, issue: null }, agentActivity: null, count: 3, flag: true, list: [null, 1] });
  });

  it("replaces secrets, names, addresses, links and ids, and the same original the same way every time", () => {
    const delivery = {
      token: "fake-bot-credential", signingSecret: "abc", user: "U0123ABCD45", team_id: "T0BSHLLUGBD", real_name: "Ada Lovelace",
      text: "<@U0123ABCD45> please look at https://example-corp.internal/a/b?token=zzz and mail ada@corp.com, ticket 6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11 / 6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11",
      url: "https://linear.app/team/issue/ABC-1/a-title",
    };
    const { body, notes } = redactDelivery(delivery);
    const text = JSON.stringify(body);
    expect(body).toMatchObject({ token: "[redacted]", signingSecret: "[redacted]" });
    for (const original of ["fake-bot-credential", "Ada Lovelace", "example-corp.internal", "ada@corp.com", "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11", "token=zzz"]) expect(text, original).not.toContain(original);
    const out = body as { user: string; text: string; team_id: string; url: string };
    expect(out.user).toMatch(/^U[A-Z0-9]{10}$/u);
    expect(out.user).not.toBe("U0123ABCD45");
    expect(out.team_id).toMatch(/^T[A-Z0-9]{10}$/u);
    expect(out.text.startsWith(`<@${out.user}>`), "the mention still names the same user").toBe(true);
    const uuids = out.text.match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}/gu) ?? [];
    expect(uuids).toHaveLength(2);
    expect(uuids[0]).toBe(uuids[1]);
    expect(out.url).toMatch(/^https:\/\/linear\.app\/[a-z0-9]{4}\/[a-z0-9]{5}\/[a-z0-9]{5}\/[a-z0-9]{7}$/u);
    expect(notes.freeTextPaths).toEqual(["$.text"]);
    expect(redactText("CONFIG_INVALID and COMPLETED are words, not ids", { redacted: 0, freeTextPaths: [] })).toBe("CONFIG_INVALID and COMPLETED are words, not ids");
  });

  it("keeps only a vendor's apex domain: workspace subdomains, every path segment, team keys and issue identifiers are replaced", () => {
    const { body } = redactDelivery({
      team_domain: "acmecorp", enterprise_name: "Acme Holdings", urlKey: "acme", team: { key: "ACME", name: "Acme Eng" }, identifier: "ACME-12",
      text: "see https://acmecorp.slack.com/archives/C0123ABCD45/p1700000000000000 and https://linear.app/acme/issue/ACME-12/fix-the-login and https://github.com/acme-org/private-repo/pull/7 (ACME-12)",
      // Assembled from parts so this file holds no token-shaped literal for a secret scan to find.
      note: `Bearer abcdefghijklmnop and ${["xapp", "1", "A0123", "4567", "abcdef"].join("-")} and ${["xoxe.xoxp", "1", "abcdef"].join("-")} and ${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTYifQ", "c2lnbmF0dXJl"].join(".")}`,
    });
    const text = JSON.stringify(body);
    for (const original of ["acmecorp", "Acme", "acme", "ACME", "private-repo", "C0123ABCD45", "fix-the-login", "abcdefghijklmnop", "xapp-1", "xoxe.", "eyJhbGci"]) expect(text, original).not.toContain(original);
    const out = body as { text: string; team: { key: string }; identifier: string };
    expect(out.text).toMatch(/https:\/\/[a-z]{8}\.slack\.com\//u);
    expect(out.text).toMatch(/https:\/\/linear\.app\//u);
    expect(out.text).toMatch(/https:\/\/github\.com\//u);
    expect(out.identifier).toMatch(/^[A-Z]{4}-12$/u);
    expect(out.team.key).toMatch(/^[A-Z]{4}$/u);
    expect(out.identifier.split("-")[0]).toBe(out.team.key);
    expect(out.text.match(/[A-Z]{4}-12/gu)).toHaveLength(1);
  });

  it("keeps standard names such as UTF-8 and replaces a UUID before the issue-identifier rule can touch it", () => {
    const notes = { redacted: 0, freeTextPaths: [] as string[] };
    const text = redactText("charset UTF-8, SHA-256 and ISO-8601; ACME-12 and 6F1F3A52-3D0E-4C1B-9A53-0F0A7C1D2E11", notes);
    expect(text).toContain("charset UTF-8, SHA-256 and ISO-8601;");
    expect(text).not.toContain("ACME-12");
    expect(text).not.toMatch(/6F1F3A52|9A53-0F0A/iu);
    expect(text).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u);
  });

  it("writes the redacted body and its manifest entry, and never overwrites a capture", () => {
    const dir = tree({ "tests/fixtures/captured/manifest.json": JSON.stringify({ fixtures: [], boundaries: {}, notProviderBodies: {} }) });
    const args = parseCaptureArgs(["--provider", "linear", "--id", "session-created", "--source", "beta webhook delivery log, 2026-12-07", "--reader-arg", "teamId=team-1"]);
    const result = captureFixture(dir, args, JSON.stringify({ agentSession: { id: "s1", issue: null }, secret: "shh" }), "2026-12-07");
    expect(result.path).toBe("tests/fixtures/captured/linear/session-created.json");
    expect(JSON.parse(readFileSync(join(dir, result.path), "utf8"))).toEqual({ agentSession: { id: "s1", issue: null }, secret: "[redacted]" });
    const manifest = JSON.parse(readFileSync(join(dir, "tests/fixtures/captured/manifest.json"), "utf8")) as CapturedManifest;
    expect(manifest.fixtures).toEqual([expect.objectContaining({ id: "session-created", kind: "captured", provider: "linear", capturedAt: "2026-12-07", readerArgs: { teamId: "team-1" } })]);
    expect(() => captureFixture(dir, args, "{}", "2026-12-07")).toThrow("already exists");
    expect(() => captureFixture(dir, { ...args, id: "other" }, "not json", "2026-12-07")).toThrow("not one JSON body");
  });

  it("refuses an incomplete command line", () => {
    expect(() => parseCaptureArgs(["--provider", "linear"])).toThrow("--id is required");
    expect(() => parseCaptureArgs(["--provider", "linear", "--id", "abc", "--source", "short"])).toThrow("--source is required");
    expect(() => parseCaptureArgs(["--bogus", "x"])).toThrow("unknown or incomplete option");
  });
});

describe("the shared state goldens", () => {
  const taskRead = ROUTES.find((route) => route.id === "tasks.read")!;

  it("are each a task read: a body the tasks.read route's schema reads, holding the task and the state it is for", () => {
    for (const name of stateGoldenNames()) {
      const golden = stateGolden(name) as { task?: Record<string, unknown> };
      expect(taskRead.response?.safeParse(golden).success, name).toBe(true);
      expect(golden.task, `${name} holds the task`).toBeDefined();
    }
  });
});
