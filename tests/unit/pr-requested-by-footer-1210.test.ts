// A pull request Rovara opens on a hosted install ends with who asked for the task and where it started ("Requested by <name> via Rovara, started from Slack"), the line the older broker path wrote with
// `developerFooter`. The task read carries the same words as an optional `startedFrom`, which a released client that parses the task read strictly never sees.
import { describe, expect, it } from "vitest";
import { DeveloperTaskResponseSchema, DeveloperTaskViewSchema } from "@agentx/contracts";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { ROVARA_PULL_REQUEST_CLOSING, ROVARA_STATUS_END, ROVARA_STATUS_START, withEvalCiLine } from "../../packages/broker/src/core/proof/pull-request-body.js";
import { withScopeBanner } from "../../packages/broker/src/core/build-step/scope-question.js";
import { developerFooter } from "../../packages/broker/src/developer/task-records.js";
import { developerTaskView } from "../../packages/broker/src/core-host/app/task-view.js";
import { SCENARIO_PLAN_TEXT, SCENARIO_SESSION, SCENARIO_TASK, greenScenario } from "../support/pr-body-scenarios.js";

const { inputs } = greenScenario("clean");
const bodyFor = (task: Record<string, unknown>) => workflowPullRequestBody({ ...SCENARIO_TASK, ...task }, inputs.workflow, SCENARIO_PLAN_TEXT(), SCENARIO_SESSION, inputs.context, inputs.proofLines);

describe("the requested-by line of a hosted pull request", () => {
  it("ends the description with the owner and 'started from Slack' for a Slack-started task", () => {
    const body = bodyFor({ developerName: "Ada Lovelace", client: "Slack" });
    expect(body.endsWith(`${ROVARA_PULL_REQUEST_CLOSING}\n\n---\n${developerFooter("Ada Lovelace", "Slack")}`)).toBe(true);
    expect(body.split("\n").at(-1)).toBe("Requested by `Ada Lovelace` via Rovara, started from Slack");
  });

  it("names the other surfaces by the words the task read says, including a task stored before the surfaces had names", () => {
    expect(bodyFor({ developerName: "Ada", client: "the web app" })).toContain("started from the web app");
    expect(bodyFor({ developerName: "Ada", client: "Linear" })).toContain("started from Linear");
    // Stored before the fix as "an AI tool": the Slack-ID name only the Slack workflow gave an owner says Slack, and a ticket says its tracker.
    expect(bodyFor({ developerName: "Slack user U0ABC123", client: "an AI tool" }).split("\n").at(-1)).toBe("Requested by the task owner via Rovara, started from Slack");
    expect(bodyFor({ developerName: "Ada", client: "an AI tool", ticket: { system: "jira" } })).toContain("started from Jira");
  });

  it("keeps the owner's name inert, with no address, mention or link", () => {
    const line = bodyFor({ developerName: "@everyone [x](https://evil.example) ada@example.com", client: "Slack" }).split("\n").at(-1)!;
    expect(line.startsWith("Requested by ")).toBe(true);
    // The name stays inside one code span (`inertName`), so the mention and the link do not act, and the address is removed.
    expect(line).toMatch(/^Requested by `[^`]*` via Rovara, started from Slack$/u);
    expect(line).not.toContain("ada@example.com");
  });

  it("adds nothing when the task carries no client, and leaves the rest of the description as it was", () => {
    const plain = bodyFor({});
    expect(plain.endsWith(ROVARA_PULL_REQUEST_CLOSING)).toBe(true);
    const withLine = bodyFor({ developerName: "Ada", client: "Slack" });
    expect(withLine.startsWith(plain)).toBe(true);
  });

  it("writes the line once however many times the description is rebuilt, and Rovara's in-place edits keep it once", () => {
    const task = { developerName: "Ada Lovelace", client: "Slack" };
    const first = bodyFor(task);
    // Every rewrite builds the description from the task again (never from the text on the code host), so a second build is the same text.
    expect(bodyFor(task)).toBe(first);
    expect(first.split("started from Slack").length - 1).toBe(1);
    expect(first.split("\n---\nRequested by").length - 1).toBe(1);
    // The edits Rovara makes to an existing description (the scope banner, the eval line) work on their own markers and leave the closing line and the requested-by line as they are.
    const bannered = withScopeBanner(withScopeBanner(first, "<!-- a -->\n"), "<!-- a -->\n");
    expect(bannered.endsWith(`\n---\n${developerFooter("Ada Lovelace", "Slack")}`)).toBe(true);
    expect(bannered.split("via Rovara, started from").length - 1).toBe(1);
    const evalEdit = withEvalCiLine(first, "Eval CI: passed");
    if (evalEdit.kind === "changed") {
      expect(evalEdit.body.endsWith(`\n---\n${developerFooter("Ada Lovelace", "Slack")}`)).toBe(true);
      expect(evalEdit.body.split("via Rovara, started from").length - 1).toBe(1);
    }
    expect(first).toContain(ROVARA_STATUS_START);
    expect(first).toContain(ROVARA_STATUS_END);
  });

  it("never puts an address or a Slack ID in the line", () => {
    for (const name of ["Slack user U0ABC123", "", "   ", "ada@example.com"]) {
      const line = bodyFor({ developerName: name, client: "Slack" }).split("\n").at(-1)!;
      expect(line).not.toMatch(/U0ABC123|@example\.com/u);
      expect(line).toMatch(/^Requested by (the task owner|`[^`]*`) via Rovara, started from Slack$/u);
    }
  });

  it("keeps the whole description within 32 KB with the line", () => {
    const body = bodyFor({ developerName: "A".repeat(500), client: "Slack" });
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(32_768);
    expect(body).toContain("started from Slack");
  });
});

describe("startedFrom on the task read", () => {
  const record = { taskId: "6f9d0c1e-2b3a-4c5d-8e7f-001122334455", title: "Waits", project: "payments", startingRevision: 1, client: "Slack", developerName: "Ada", createdAt: "2026-12-09T10:00:00.000Z", updatedAt: "2026-12-09T10:00:00.000Z" };
  const view = { status: "STARTING", startupReason: undefined, queuedStart: undefined };

  it("is sent for the stored client, and a task stored as an AI tool with a ticket says its tracker", async () => {
    const read = await developerTaskView(record as never, view as never, {} as never);
    expect(read["startedFrom"]).toBe("Slack");
    expect(read["client"]).toBe("Slack");
    expect((await developerTaskView({ ...record, client: "an AI tool", ticket: { system: "linear" } } as never, view as never, {} as never))["startedFrom"]).toBe("Linear");
  });

  it("is parsed by the current schema, and an older strict schema that does not name it still parses the answer", async () => {
    const read = await developerTaskView(record as never, view as never, {} as never);
    expect(DeveloperTaskResponseSchema.parse({ task: read }).task.startedFrom).toBe("Slack");
    // A released client's schema is the current one without the field: it ignores a key it does not name (no `.strict()` at the top level).
    const older = DeveloperTaskViewSchema.omit({ startedFrom: true });
    expect(Object.keys(older.shape)).not.toContain("startedFrom");
    expect(older.safeParse(read).success).toBe(true);
    expect(older.parse(read)).not.toHaveProperty("startedFrom");
    // An older Code sends none, and a value that is not words does not make the whole task unreadable.
    const without = { ...read };
    delete without["startedFrom"];
    expect(DeveloperTaskViewSchema.parse(without).startedFrom).toBeUndefined();
    expect(DeveloperTaskViewSchema.parse({ ...read, startedFrom: 7 }).startedFrom).toBeUndefined();
  });
});
