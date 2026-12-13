// CONNECTORS F0 (CONNECTOR-FRAMEWORK-DESIGN-1213, contract test 1): the manifests parse and are unique, they agree with the code that really asks for the scopes, the registry names every source once, the six closed source lists stay
// pinned (the task kinds list grows with a shipped connector: Jira did), and a task's source reads right: Linear says "Linear" (it said "api"), Slack says "Slack" (it said "web"), Jira says "Jira".
import { describe, expect, it } from "vitest";
import { CODE_INTENT_SOURCES, INTAKE_CHANNELS, SOURCE_MANIFESTS, SourceManifestSchema, TASK_SOURCE_KINDS, TaskViewSchema, WORK_ORIGINS, JIRA_MANIFEST, LINEAR_MANIFEST, SLACK_MANIFEST } from "@agentx/contracts";
import { createSourceRegistry, SOURCE_REGISTRY, sourceOfRecord, taskKindOfConnector } from "../../packages/broker/src/core/sources/registry.js";
import { LINEAR_SCOPES } from "../../packages/broker/src/aws/linear-oauth-client.js";
import { SLACK_INSTALL_BOT_SCOPES } from "../../packages/broker/src/aws/slack-company-install.js";
import { TRACKER_STARTS_PER_PERSON_HOUR } from "../../packages/broker/src/core/intake/trigger.js";
import { assembleTaskView, projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";

describe("the manifests", () => {
  it("parse, have one id each, and the registry holds exactly them", () => {
    for (const manifest of SOURCE_MANIFESTS) expect(SourceManifestSchema.safeParse(manifest).success).toBe(true);
    const ids = SOURCE_MANIFESTS.map((manifest) => manifest.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(SOURCE_REGISTRY.all().map((entry) => entry.manifest.id)).toEqual(ids);
    expect(ids).toEqual(["slack", "linear", "jira"]);
  });
  it("a second entry with one id is refused, and a manifest with an unknown key or a bad id is refused", () => {
    expect(() => createSourceRegistry([{ manifest: SLACK_MANIFEST }, { manifest: SLACK_MANIFEST }])).toThrow(/registered twice/);
    expect(SourceManifestSchema.safeParse({ ...LINEAR_MANIFEST, extra: true }).success).toBe(false);
    expect(SourceManifestSchema.safeParse({ ...LINEAR_MANIFEST, id: "Linear!" }).success).toBe(false);
  });
  it("say what the code does: the scopes the install and the OAuth ask for, and the hourly bound a person's tracker starts have", () => {
    expect(LINEAR_MANIFEST.auth).toMatchObject({ kind: "oauth2", scopes: [...LINEAR_SCOPES] });
    expect(SLACK_MANIFEST.auth).toMatchObject({ kind: "app_install", scopes: [...SLACK_INSTALL_BOT_SCOPES] });
    expect(LINEAR_MANIFEST.limits.startsPerPersonHour).toBe(TRACKER_STARTS_PER_PERSON_HOUR);
    expect(JIRA_MANIFEST.limits.startsPerPersonHour).toBe(TRACKER_STARTS_PER_PERSON_HOUR);
  });
  it("Jira has ONE sign-in method, a pasted scoped token held to the vendor's one gateway host, and a secret never shown", () => {
    expect(JIRA_MANIFEST.auth.kind).toBe("api_token");
    if (JIRA_MANIFEST.auth.kind !== "api_token") return;
    expect(JIRA_MANIFEST.auth.hostRule).toBe("fixed");
    expect(JIRA_MANIFEST.auth.hostSuffix).toBe("api.atlassian.com");
    expect(JIRA_MANIFEST.auth.scopes).toEqual(["read:jira-work", "write:jira-work"]);
    expect(JIRA_MANIFEST.auth.fields.filter((field) => field.kind === "secret").map((field) => field.id)).toEqual(["token"]);
  });
});

describe("the closed source lists stay closed (owner decision 62)", () => {
  it("none grows: a source added later is a registry entry plus a tracker system, never a new word here", () => {
    expect([...WORK_ORIGINS]).toEqual(["app", "cli", "mcp", "slack", "linear", "jira", "github_issue", "tracker", "offer", "test_run", "event", "schedule", "chain", "nightly", "automatic"]);
    expect([...CODE_INTENT_SOURCES]).toEqual(["app", "cli", "mcp", "slack", "linear", "jira", "github_issue", "tracker", "offer"]);
    expect([...INTAKE_CHANNELS]).toEqual(["web", "cli", "slack", "linear", "jira", "github_issue", "tracker", "session", "offer"]);
    expect([...TASK_SOURCE_KINDS]).toEqual(["web", "slack", "linear", "jira", "github", "api"]);
  });
});

describe("where a task says it came from", () => {
  const rows: Array<{ name: string; record: Parameters<typeof sourceOfRecord>[0]; want: { kind: string; connector?: string; label: string } }> = [
    { name: "a Linear ticket (origin tracker, client Linear: it said api)", record: { origin: "tracker", client: "Linear", ticket: { system: "linear" } }, want: { kind: "linear", connector: "linear", label: "Linear" } },
    { name: "a Linear ticket kept only by its client words", record: { origin: "tracker", client: "Linear" }, want: { kind: "linear", connector: "linear", label: "Linear" } },
    { name: "Slack's start through the web route (origin app, client Slack: it said web)", record: { origin: "app", client: "Slack" }, want: { kind: "slack", connector: "slack", label: "Slack" } },
    { name: "a task whose origin is slack", record: { origin: "slack", client: "Slack" }, want: { kind: "slack", connector: "slack", label: "Slack" } },
    { name: "an old Slack task with no origin but a Slack user", record: { client: "an AI tool", slackUserId: "U123" }, want: { kind: "slack", connector: "slack", label: "Slack" } },
    { name: "a Jira ticket", record: { origin: "tracker", client: "Jira", ticket: { system: "jira" } }, want: { kind: "jira", connector: "jira", label: "Jira" } },
    { name: "a ticket tracker Rovara has no entry for", record: { origin: "tracker", client: "a ticket tracker", ticket: { system: "sim" } }, want: { kind: "api", label: "API" } },
    { name: "a GitHub issue", record: { origin: "github_issue", client: "GitHub" }, want: { kind: "github", label: "GitHub" } },
    { name: "the web app", record: { origin: "app", client: "the web app" }, want: { kind: "web", label: "Web" } },
    { name: "the CLI", record: { origin: "cli", client: "the CLI" }, want: { kind: "api", label: "API" } },
    { name: "Slack's company start (origin cli, the linked Slack account on the record) is Slack, not the API", record: { origin: "cli", client: "Slack", slackUserId: "U123" }, want: { kind: "slack", connector: "slack", label: "Slack" } },
    { name: "a web start by a person who linked Slack (the account rides on every surface they start from) stays Web", record: { origin: "app", client: "the web app", slackUserId: "U123" }, want: { kind: "web", label: "Web" } },
    { name: "a CLI start by a person who linked Slack stays the API", record: { origin: "cli", client: "the CLI", slackUserId: "U123" }, want: { kind: "api", label: "API" } },
    { name: "a CLI start that CLAIMS to be Slack stays the CLI", record: { origin: "cli", client: "Slack" }, want: { kind: "api", label: "API" } },
    { name: "an old record with the web app's client and no origin", record: { client: "the web app" }, want: { kind: "web", label: "Web" } },
    { name: "a schedule", record: { origin: "schedule", client: "an AI tool" }, want: { kind: "api", label: "API" } },
  ];
  for (const { name, record, want } of rows) it(name, () => { expect(sourceOfRecord(record)).toEqual(want); });

  it("every shipped connector is its own kind, and a registered source the list does not name is still shown by its own name, never the word api alone", () => {
    for (const entry of SOURCE_REGISTRY.all()) expect(taskKindOfConnector(entry.manifest.id)).toBe(entry.manifest.id);
    expect(taskKindOfConnector("asana")).toBe("api");
    expect(taskKindOfConnector("slack")).toBe("slack");
  });

  it("the task view carries kind, connector and label, and still parses", () => {
    const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow: { stage: "IMPLEMENT", state: "RUNNING", path: "QUICK", definitionVersion: "1.1.0", revision: 3 } as never };
    const core = projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [], owner: { id: "dev-1", name: "Ada" }, readerIsOwner: true });
    const record = { taskId: "11111111-1111-4111-8111-111111111111", project: "payments", developerId: "dev-1", developerName: "Ada", title: "T", requestText: "ask", updatedAt: "2026-12-13T12:00:00.000Z", origin: "tracker", client: "Linear", ticket: { system: "linear", id: "ENG-1" }, workflow: { revision: 3 } } as never;
    const view = assembleTaskView(record, core);
    expect(view.source).toMatchObject({ kind: "linear", connector: "linear", label: "Linear", requestedBy: { id: "dev-1", name: "Ada" } });
    expect(TaskViewSchema.safeParse(view).success).toBe(true);
    // A reader that has not heard of `connector` and `label` still reads the view (tolerant read).
    const old = { ...view, source: { kind: view.source.kind, requestedBy: view.source.requestedBy } };
    expect(TaskViewSchema.safeParse(old).success).toBe(true);
  });
});
