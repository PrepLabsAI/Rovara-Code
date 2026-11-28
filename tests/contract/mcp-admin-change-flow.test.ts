// tests/contract/mcp-admin-change-flow.test.ts
// Spec 025 User Story 6, SC-005, SC-011, SC-013, end to end: agentx mcp's server, the broker in
// process, an admin sign-in, and a client with or without elicitation.
// #1650: a change that names a project (a channel binding, a revision) is planned by name alone, which no company holds, so it is refused at planning (no project is
// found); #1662 removes those planners. The old engine's thread workspace route the per-person limit was tried on refuses too, so the limit is read as it applies.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readWorkspaceLimits } from "../../packages/broker/src/developer/limits.js";
import { createAdminChangeBroker } from "../support/admin-change-broker.js";
import { adminSignedInClient } from "../support/mcp-broker-client.js";

const CONFIG = { adminApiVersion: "1.1", confirm: { elicitation: true, slack: true } };
const PLANTED = `ghp_${"E".repeat(36)}`;
let lines: string[] = [];
beforeEach(() => { lines = []; vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(String(line)); }); });
afterEach(() => vi.restoreAllMocks());

describe("an admin changes AgentX from an AI tool (US6)", () => {



  it("offers no change tool, and refuses a direct call, when neither method is available (FR-041, US6 scenario 4)", async () => {
    const broker = await createAdminChangeBroker({ slackLinked: false });
    const mcp = await adminSignedInClient(broker, { elicitation: false, clock: broker.clock, config: CONFIG });
    await expect.poll(async () => (await mcp.names()).includes("agentx_admin_changes")).toBe(true);
    expect((await mcp.names()).filter((name) => name.startsWith("agentx_admin_") && !["agentx_admin_changes", "agentx_admin_health", "agentx_admin_failed_tasks", "agentx_admin_turns", "agentx_admin_usage", "agentx_admin_list_projects", "agentx_admin_list_channels", "agentx_admin_list_credentials", "agentx_admin_list_workspaces"].includes(name))).toEqual([]);
    expect((await mcp.tool("agentx_admin_bind_channel", { channel: "C0LEDGER01", project: "payments" })).error).toMatchObject({ code: "CONFIRMATION_UNAVAILABLE" });
  });

  it("changes the per-person limit with no stack update, and the next creation reads it (SC-013, US6 scenario 7)", async () => {
    const broker = await createAdminChangeBroker();
    const mcp = await adminSignedInClient(broker, { elicitation: "accept", clock: broker.clock, config: CONFIG });
    await expect.poll(async () => (await mcp.names()).includes("agentx_admin_set_workspace_limits")).toBe(true);
    expect((await mcp.tool("agentx_admin_set_workspace_limits", { per_person: 1 })).value).toMatchObject({ outcome: "applied" });
    // The limit a workspace creation reads, from the setting rather than the stack's parameters.
    expect(await readWorkspaceLimits(broker.db, "state", { member: 3, organization: 30 })).toMatchObject({ member: 1, source: "setting" });
    // The harness has no CloudFormation client at all: nothing could have updated a stack.
  });

});

const REVISION = (orchestratorInstructions: string) => ({ definition: { name: "payments", revision: 2, repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }], setup: [], readiness: [], orchestratorInstructions } });

describe("a planted secret, end to end (SC-004, ruling R3)", () => {
  it("never reaches a log line, a pop-up, a tool result or an audit record", async () => {
    const broker = await createAdminChangeBroker();
    const mcp = await adminSignedInClient(broker, { elicitation: false, clock: broker.clock, config: CONFIG });
    const popUp = await adminSignedInClient(broker, { elicitation: "decline", clock: broker.clock, config: CONFIG });
    await expect.poll(async () => (await mcp.names()).includes("agentx_admin_register_project_revision")).toBe(true);
    await expect.poll(async () => (await popUp.names()).includes("agentx_admin_register_project_revision")).toBe(true);
    // #1650: a revision names its project by name alone, which no company holds: refused at planning, with no change stored and nothing asked.
    const refused = { code: "INVALID_REQUEST", message: "project payments has no revision yet; register its first revision with agentx admin project register" };
    expect((await mcp.tool("agentx_admin_register_project_revision", REVISION(`Use ${PLANTED}.`))).error).toMatchObject(refused);
    expect((await popUp.tool("agentx_admin_register_project_revision", REVISION(`Also ${PLANTED}.`))).error).toMatchObject(refused);
    expect(popUp.asked).toHaveLength(0);
    expect(broker.db.find((item) => item.entityType === "ADMIN_CHANGE")).toEqual([]);
    // The credential tool's planted input is refused at planning, before any change is stored.
    const credential = await popUp.tool("agentx_admin_register_credential", { ref: "linear", type: "static-secret", secret_name: `agentx/connectors/${PLANTED}` });
    expect(credential.error).toMatchObject({ code: "INVALID_REQUEST" });
    await popUp.tool("agentx_admin_changes");
    await mcp.tool("agentx_admin_changes");
    const audits = broker.db.find((item) => item.entityType === "ADMIN_CHANGE_AUDIT");
    expect(audits.map((item) => item.kind).sort()).toEqual(["register_credential", "register_project_revision", "register_project_revision"]);
    expect(audits.map((item) => item.status)).toEqual(["failed", "failed", "failed"]);
    expect(JSON.stringify(audits)).toContain("[REDACTED]");
    const shown = { audits, answers: [...mcp.answers, ...popUp.answers], asked: popUp.asked, logs: [lines, mcp.stderr, popUp.stderr] };
    for (const [where, value] of Object.entries(shown)) expect(JSON.stringify(value), where).not.toContain(PLANTED);
  });
});
