// Where a task says it came from (beta 2026-12-09: a task started from Slack read "client: an AI tool" in its task read). Every surface that starts a task says its own words: Slack, Linear, the web app, the
// CLI, and "an AI tool" only for an MCP client Rovara has no name for. A task stored before the fix kept "an AI tool" for all of them; the read corrects only what its record proves.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SCRIPT_TOKEN_CLIENT_NAME, cleanClientName, clientNameOfRecord, trackerClientName } from "@agentx/contracts";
import { developerFooter } from "../../packages/broker/src/developer/task-records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { TaskStartCaller } from "../../packages/broker/src/core/task-flow/deps.js";
import { createHarness } from "../support/task-flow-harness.js";

/** One task started the way a surface starts it; what the task's record keeps as its client. */
async function clientOf(caller: (owner: TaskStartCaller) => TaskStartCaller, body: Record<string, unknown> = {}): Promise<string> {
  const h = createHarness({ understandFirst: false });
  await h.registerProject();
  const started = await h.flow.start(caller(h.owner), { requestId: randomUUID(), project: "payments", instructions: "Retry failed payments", workflow: true, workflowPath: "QUICK", ...body });
  return ((await h.store.get(taskKey(started.task.taskId))) as unknown as { client: string }).client;
}

describe("a started task says where it came from", () => {
  it("Slack: the Slack workflow's start (client \"slack\" in the body, the developer route's cli origin) reads Slack, not an AI tool", async () => {
    expect(await clientOf((owner) => ({ ...owner, client: undefined, origin: "cli" }), { client: "slack" })).toBe("Slack");
  });
  it("the web app: Cloud's own client (client \"Rovara Cloud\") reads the web app, and the website's own sign-in does whatever the body says", async () => {
    expect(await clientOf((owner) => ({ ...owner, client: "rovara-web", origin: "app" }), { client: "Rovara Cloud" })).toBe("the web app");
    expect(await clientOf((owner) => ({ ...owner, client: "rovara-web", origin: "app", webApp: true }))).toBe("the web app");
    expect(await clientOf((owner) => ({ ...owner, client: "rovara-web", origin: "app", webApp: true }), { client: "claude-code" }), "a body cannot move the website's own start").toBe("the web app");
  });
  it("the CLI: `session start` (client \"agentx-cli\") reads the CLI", async () => {
    expect(await clientOf((owner) => ({ ...owner, client: undefined, origin: "cli" }), { client: "agentx-cli" })).toBe("the CLI");
  });
  it("an AI tool over MCP: its own name for the three Rovara knows, \"an AI tool\" for any other, and for a start that names nothing", async () => {
    expect(await clientOf((owner) => ({ ...owner, client: undefined, origin: "cli" }), { client: "claude-code" })).toBe("Claude Code");
    expect(await clientOf((owner) => ({ ...owner, client: undefined, origin: "cli" }), { client: "codex-mcp-client" })).toBe("Codex");
    expect(await clientOf((owner) => ({ ...owner, client: undefined, origin: "cli" }), { client: "some-new-editor" })).toBe("an AI tool");
    expect(await clientOf((owner) => ({ ...owner, client: undefined, origin: "cli" }))).toBe("an AI tool");
  });
  it("a ticket: the tracker the ticket is in, from the ticket the start carries (never from a body), and a tracker with no word of its own is \"a ticket tracker\"", async () => {
    const ticket = (system: string) => ({ system, id: "ENG-1", url: "https://tracker.example.test/ENG-1" });
    expect(await clientOf((owner) => ({ ...owner, origin: "tracker", ticket: ticket("linear") }))).toBe("Linear");
    expect(await clientOf((owner) => ({ ...owner, origin: "tracker", ticket: ticket("jira") }), { client: "slack" }), "a body cannot rename a ticket's task").toBe("Jira");
    expect(await clientOf((owner) => ({ ...owner, origin: "tracker", ticket: ticket("github") }))).toBe("GitHub");
    expect(await clientOf((owner) => ({ ...owner, origin: "tracker", ticket: ticket("asana-ish") }))).toBe("a ticket tracker");
  });
  it("a script token keeps its fixed words whatever it sends", async () => {
    expect(await clientOf((owner) => ({ ...owner, client: undefined, origin: "cli", scriptToken: { tokenId: "tok_1", name: "Nightly" } as never }), { client: "slack" })).toBe(SCRIPT_TOKEN_CLIENT_NAME);
  });
});

describe("the words themselves", () => {
  it("maps each surface's one word, only for the whole name", () => {
    expect(["slack", "Slack", "SLACK"].map(cleanClientName)).toEqual(["Slack", "Slack", "Slack"]);
    expect(["Rovara Cloud", "web", "app"].map(cleanClientName)).toEqual(["the web app", "the web app", "the web app"]);
    expect(["agentx-cli", "cli"].map(cleanClientName)).toEqual(["the CLI", "the CLI"]);
    expect(["linear", "jira", "github", "github_issue"].map(cleanClientName)).toEqual(["Linear", "Jira", "GitHub", "GitHub"]);
    // Free text that only contains a surface's word is still "an AI tool": the footer text is never a client's own.
    expect(["slack-bot-9000", "my cli tool", "@everyone slack"].map(cleanClientName)).toEqual(["an AI tool", "an AI tool", "an AI tool"]);
    expect(cleanClientName(undefined)).toBe("an AI tool");
    // Cleaning a name a task already kept gives the same words back (a wiki build started again from its task passes the task's client on).
    expect(["Slack", "the web app", "the CLI", "Linear", "Jira", "GitHub", "Claude Code", "Codex", "Cursor", "an AI tool"].map(cleanClientName)).toEqual(["Slack", "the web app", "the CLI", "Linear", "Jira", "GitHub", "Claude Code", "Codex", "Cursor", "an AI tool"]);
  });
  it("names a tracker, or says it is a ticket tracker", () => {
    expect(["linear", "Jira", " github "].map(trackerClientName)).toEqual(["Linear", "Jira", "GitHub"]);
    expect([trackerClientName("asana"), trackerClientName(undefined), trackerClientName("slack")]).toEqual(["a ticket tracker", "a ticket tracker", "a ticket tracker"]);
  });
  it("the footer and the thread post read naturally with each", () => {
    for (const [client, said] of [["Slack", "started from Slack"], ["the web app", "started from the web app"], ["the CLI", "started from the CLI"], ["Linear", "started from Linear"], ["an AI tool", "started from an AI tool"]] as const) {
      expect(developerFooter("Maya Chen", client)).toBe(`Requested by \`Maya Chen\` via Rovara, ${said}`);
    }
  });
});

describe("older tasks: the read corrects only what the record proves", () => {
  const old = { client: "an AI tool" };
  it("a task stored with its own words is said as stored", () => {
    expect(clientNameOfRecord({ client: "Slack", origin: "cli" })).toBe("Slack");
    expect(clientNameOfRecord({ client: "Claude Code", origin: "app" })).toBe("Claude Code");
  });
  it("an old \"an AI tool\" with a ticket on it is that ticket's tracker (certain)", () => {
    expect(clientNameOfRecord({ ...old, origin: "tracker", ticket: { system: "linear" } })).toBe("Linear");
    expect(clientNameOfRecord({ ...old, ticket: { system: "monday" } })).toBe("a ticket tracker");
  });
  it("an old one whose owner has only the Slack-ID name is Slack (only the Slack workflow gave that name)", () => {
    expect(clientNameOfRecord({ ...old, origin: "cli", developerName: "Slack user U0MAYA001" })).toBe("Slack");
  });
  it("an old one from a signed-in app (origin app) is \"a signed-in app\": the web app, or another app the company signed in, so nothing narrower is claimed", () => {
    expect(clientNameOfRecord({ ...old, origin: "app" })).toBe("a signed-in app");
  });
  it("an old one from the CLI, an AI tool or Slack with no sign of it (they shared one route and one stored word) keeps \"an AI tool\": it is not rewritten to a guess", () => {
    expect(clientNameOfRecord({ ...old, origin: "cli", developerName: "Maya Chen" })).toBe("an AI tool");
    expect(clientNameOfRecord({ ...old })).toBe("an AI tool");
  });
});
