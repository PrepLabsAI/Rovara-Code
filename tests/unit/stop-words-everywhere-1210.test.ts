// One-plan 1210, wording lane: the SAME stop says the SAME sentence in every channel. The words table (`STOP_TABLE`, through `stopOf`) is the only source of a stop's cause and its action; Slack (a task view, a stop raised before a
// task existed, and the workflow thread card), Linear (a task view's activity and a stop's error activity) and the web notice all render from it. An action that needs the web is a link to the task page in a chat; an action nobody
// here can take reads "Waiting on <who>."
import { describe, expect, it } from "vitest";
import { STOP_CODES, WorkflowSnapshotSchema, blockWorkflow, createCandidateManifest, createWorkflowSnapshot, stopOf, type StopCode, type TaskView, type TypedStop } from "@agentx/contracts";
import {
  actionWords, renderLinearActivity, renderLinearStop, renderMessage, renderStopNotice, renderWebLine, stopNoticeText, stopSentence, stopWordsOf, typedStopFor, typedStopOf,
} from "../../packages/broker/src/core/notifier/index.js";
import { stopRefOf } from "../../packages/broker/src/core/task-view/stop-ref.js";
import { workflowMessage } from "../../packages/broker/src/developer/workflow-messages.js";
import { taskPageStage } from "../../packages/broker/src/aws/developer-tasks.js";

const TASK = "11111111-2222-4333-8444-555555555555";
const PAGE = "https://app.rovara.example/s/ses_1";
const ctx = { taskUrl: PAGE };

/** A stopped task view for a stop, the way the task read builds one: the headline is "Stopped." and the cause, the action is the stop's own. */
const viewOf = (stop: TypedStop): TaskView => ({
  id: TASK, version: 3, project: { id: "p_1", name: "Orders web" }, source: { kind: "slack", requestedBy: { id: "u_1", name: "Dana" } }, asked: "add a CSV export button", title: "Add CSV export",
  stage: "build", status: "stopped", headline: `Stopped. ${stop.cause}`, move: { who: "you" }, secondary: [], stop, action: stop.action,
  proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: "2026-12-10T12:00:00.000Z",
} as unknown as TaskView);

// One stop of each kind of action: a move nobody here can take (whose), a button a chat can press (retry), an action that needs the web (add the secret), and the catch-all with its reference.
const STOPS: Array<[string, TypedStop]> = [
  ["waiting on an admin", stopOf("REPO_ACCESS_LOST")],
  ["waiting on the owner", stopOf("COMPANY_LIMIT_REACHED", { state: "reached" })],
  ["waiting on someone outside Rovara", stopOf("BRANCH_PROTECTED")],
  ["a retry a chat can press", stopOf("MODEL_UNAVAILABLE", { model: "Claude Sonnet 5.5" })],
  ["an action that needs the web", stopOf("SECRET_MISSING", { secret: "NPM_TOKEN" })],
  ["the catch-all with its reference", stopOf("PLATFORM_ERROR", {}, { incidentRef: "INC-0A1B2C3D" })],
];

const textOf = (message: ReturnType<typeof renderMessage>): string => `${message.text}\n${JSON.stringify(message.parts)}`;
const linearText = (activity: ReturnType<typeof renderLinearActivity>): string => (activity.type === "action" ? activity.parameter : activity.body);

describe("the same stop says the same sentence in Slack, Linear and the web", () => {
  it.each(STOPS)("%s", (_name, stop) => {
    const view = viewOf(stop);
    const words = actionWords(stop.action, { format: "plain", linkUrl: PAGE });
    const web = renderWebLine(view);
    const slack = renderMessage(view, ctx);
    const linear = renderLinearActivity(view, ctx);
    const slackBefore = stopNoticeText(stop, { format: "slack", linkUrl: PAGE });
    const linearBefore = renderLinearStop(stop, { linkUrl: PAGE });

    // The cause is the table's, word for word, everywhere.
    expect(view.headline).toContain(stop.cause);
    expect(web.headline).toContain(stop.cause);
    expect(slack.text).toContain(stop.cause);
    expect(linearText(linear)).toContain(stop.cause);
    expect(slackBefore).toContain(stop.cause);
    expect(linearBefore.type === "error" ? linearBefore.body : "").toContain(stop.cause);

    // The action is the table's, everywhere: "Waiting on X" when nobody here can act, else its label (a button or a link to the task page).
    expect(web.actionLabel).toBe(stop.action.label);
    if (!stop.action.allowed) {
      expect(stop.action.label).toMatch(/^Waiting on /u);
      for (const text of [slack.text, linearText(linear), slackBefore, linearBefore.type === "error" ? linearBefore.body : ""]) expect(text).toContain(`${stop.action.label}.`);
      expect(JSON.stringify(slack.parts)).not.toContain("rovara_task:waiting");
    } else {
      expect(slack.parts.some((part) => part.type === "actions" && part.actions.some((a) => a.type !== "select" && a.label === stop.action.label))).toBe(true);
      expect(linearText(linear)).toContain(words);
      expect(slackBefore).toContain(`<${PAGE}|${stop.action.label}>`);
      expect(linearBefore.type === "error" ? linearBefore.body : "").toContain(words);
    }
    // The incident reference is said once, never twice: the catch-all's cause already carries it.
    if (stop.incidentRef !== undefined) {
      for (const text of [linearText(linear), slackBefore, linearBefore.type === "error" ? linearBefore.body : ""]) expect(text.split(stop.incidentRef)).toHaveLength(2);
      for (const text of [slack.text, linearText(linear), slackBefore, linearBefore.type === "error" ? linearBefore.body : ""]) expect(text).not.toContain("Reference:");
      expect(slack.text).toContain(stop.incidentRef);
    }
  });

  it("an action a chat cannot press is a link to the task page; with no page address the words say where to go", () => {
    const secret = stopOf("SECRET_MISSING", { secret: "NPM_TOKEN" });
    expect(stopSentence(secret, { format: "slack", linkUrl: PAGE })).toBe(`Stopped: ${secret.cause} <${PAGE}|${secret.action.label}>`);
    expect(stopSentence(secret, { format: "plain", linkUrl: PAGE })).toBe(`Stopped: ${secret.cause} ${secret.action.label}: ${PAGE}`);
    expect(stopSentence(secret)).toBe(`Stopped: ${secret.cause} To add the project secret, open the task in Rovara.`);
    expect(renderStopNotice(secret, { linkUrl: PAGE }).parts).toHaveLength(2);
    // Nothing to press when nobody here can: the words, and a link to the task page (not an action button).
    const waiting = renderStopNotice(stopOf("REPO_ACCESS_LOST"), { linkUrl: PAGE });
    expect(waiting.parts[1]).toMatchObject({ type: "actions", actions: [{ type: "link", label: "Open the task", url: PAGE }] });
  });

  it("a reader who may not press the action reads who can, in the same words in a chat", () => {
    const secret = { ...stopOf("SECRET_MISSING", { secret: "NPM_TOKEN" }) };
    const refused = { ...secret, action: { ...secret.action, allowed: false, whyNot: "An admin can do this." } };
    expect(actionWords(refused.action)).toBe("Add the project secret: An admin can do this.");
    expect(renderMessage(viewOf(refused), ctx).text).toContain("Add the project secret: An admin can do this.");
  });
});

describe("only Retry and Add the secret are pressable; every other stop is Waiting on X plus the task link", () => {
  it("across the whole code list, an allowed action is step.retry or secret.add, and a limit, setup, GitHub, network, link or ask stop is never a button", () => {
    const params = { model: "Claude Sonnet 5.5", secret: "NPM_TOKEN", check: "Unit tests", host: "example.com", service: "Postgres", role: "CRITIC", reason: "TIMEOUT" };
    for (const code of STOP_CODES) {
      const stop = typedStopFor(code, params, { incidentSeed: "evt_1" });
      if (stop.action.allowed) expect(["step.retry", "secret.add"], code).toContain(stop.action.id);
    }
    for (const code of ["COMPANY_LIMIT_REACHED", "AI_NOT_SET_UP", "INSTALL_FAILED", "SERVICE_MISSING", "REPO_ACCESS_LOST", "NETWORK_BLOCKED", "NOT_ALLOWED"] as const) {
      const stop = typedStopFor(code, { state: "reached" });
      expect(stop.action.allowed, code).toBe(false);
      expect(stop.action.label, code).toMatch(/^Waiting on /u);
      // Slack (a view, and a stop before a task), Linear (a view, and a stop before a task): the words and the task link, no pressable action.
      const slack = renderMessage(viewOf(stop), ctx);
      expect(JSON.stringify(slack.parts)).not.toContain(`rovara_task:${stop.action.id}`);
      expect(slack.text).toContain(`${stop.action.label}.`);
      const sentence = stopNoticeText(stop, { format: "slack", linkUrl: PAGE });
      expect(sentence).toContain(`${stop.action.label}. <${PAGE}|Open the task>`);
      expect(renderStopNotice(stop, { linkUrl: PAGE }).parts.flatMap((part) => (part.type === "actions" ? part.actions : [])).every((action) => action.type === "link" && action.label === "Open the task")).toBe(true);
      const linear = renderLinearActivity(viewOf(stop), ctx);
      expect(linearText(linear)).toContain(`${stop.action.label}. Open the task: ${PAGE}`);
      const before = renderLinearStop(stop, { linkUrl: PAGE });
      expect(before.type === "error" ? before.body : "").toContain(`${stop.action.label}. Open the task: ${PAGE}`);
    }
  });

  it("a person Rovara does not know yet is asked to link their account, and the link says so: never \"Waiting on the person who asked\", never \"Open the task\"", () => {
    const LINK = "https://app.rovara.example/link/abc";
    const stop = typedStopFor("ACCOUNT_NOT_LINKED", {});
    expect(stop.cause).toContain("Link your account");
    const slack = stopNoticeText(stop, { format: "slack", linkUrl: LINK });
    const linear = renderLinearStop(stop, { linkUrl: LINK });
    expect(slack).toBe(`Stopped: ${stop.cause} <${LINK}|Link your account>`);
    expect(linear).toEqual({ type: "error", body: `Stopped: ${stop.cause} Link your account: ${LINK}` });
    for (const text of [slack, linear.type === "error" ? linear.body : "", stopNoticeText(stop)]) {
      expect(text).not.toContain("Waiting on");
      expect(text).not.toContain("Open the task");
    }
    expect(stopNoticeText(stop)).toBe(`Stopped: ${stop.cause}`);
    const link = renderStopNotice(stop, { linkUrl: LINK });
    expect(link.parts[1]).toMatchObject({ type: "actions", actions: [{ type: "link", label: "Link your account", url: LINK }] });
    expect(link.text).not.toContain("Waiting on");
  });

  it("the incident reference is the one stopRefOf makes, in the notifier and on the page", () => {
    expect(typedStopFor("PLATFORM_ERROR", {}, { incidentSeed: "evt_abc" }).incidentRef).toBe(stopRefOf("evt_abc"));
    expect(typedStopOf(new Error("boom"), { incidentSeed: "evt_abc" }).incidentRef).toBe(stopRefOf("evt_abc"));
  });
});

describe("no chat has stop words of its own", () => {
  it.each([...STOP_CODES] as StopCode[])("%s: the stop raised before a task existed IS the table's stop", (code) => {
    const params = { model: "Claude Sonnet 5.5", secret: "NPM_TOKEN", check: "Unit tests", host: "example.com", service: "Postgres", role: "CRITIC", reason: "TIMEOUT" };
    const raised = typedStopFor(code, params, { incidentSeed: "evt_1" });
    const table = stopOf(code, params, raised.incidentRef === undefined ? {} : { incidentRef: raised.incidentRef });
    expect(raised.cause).toBe(table.cause);
    expect(raised.fixer).toBe(table.fixer);
    expect(raised.action).toEqual(table.action);
    const plain = stopOf(code, params);
    expect(stopWordsOf(code, params)).toEqual({ cause: plain.cause, fixer: plain.fixer, action: { id: plain.action.id, label: plain.action.label } });
  });
});

describe("the retired Slack thread card and the Slack task page say the same stop", () => {
  const NOW = "2026-12-10T12:00:00.000Z";
  const CODE = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
  const base = () => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "WAITING", candidate: CODE,
    verification: { candidateDigest: CODE.digest, producer: "broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
    checkPolicy: { required: [{ id: "unit", label: "Unit", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
  });

  it("a blocked step with a typed stop reads the table's cause and action in the thread card and on the task page", () => {
    const stop = stopOf("REVIEW_COULD_NOT_RUN", { role: "CRITIC", reason: "TIMEOUT" });
    const blocked = blockWorkflow(base(), "the review could not run", NOW, { typedStop: stop });
    const card = workflowMessage({ taskId: TASK, workflow: blocked, taskPageUrl: PAGE })!;
    expect(card.text).toBe(stopSentence(stop, { format: "slack", linkUrl: PAGE }));
    expect(taskPageStage(blocked, false, true)).toEqual({ status: `Stopped: ${stop.cause}`, nextStep: actionWords(stop.action) });
    // A block nobody typed keeps the step's own copy.
    const plain = blockWorkflow(base(), "the checks couldn't run", NOW);
    expect(workflowMessage({ taskId: TASK, workflow: plain, taskPageUrl: PAGE })!.text).not.toContain("Stopped:");
  });
});
