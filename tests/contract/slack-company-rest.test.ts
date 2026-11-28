// L2-2 PR 18d (DEC 254o b): Slack company mode for the notifier and the hosted Slack service (the reconciler's sweeps are in stuck-cancels / unwaited-tasks /
// session-reconciler tests). #1650: the notifier's split between the install's own work and company work is gone (slack-company-notices.ts was deleted with it), so
// its routing tests went too; the notifier is one company handler.
import { describe, expect, it, vi } from "vitest";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { createSlackWorkspaceBindings } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { createSlackWorkspaceTokens } from "../../packages/broker/src/aws/slack-workspace-tokens.js";
import { serviceSlackWorkspacesFromEnvironment } from "../../packages/slack-service/src/slack-company-workspaces.js";
import { createWorkspaceSlackClients } from "../../packages/slack-service/src/slack-workspace-clients.js";

const B = "org_bbbbbbbbbbbbbbbbbbbb";
const INSTALL = "T0INSTALL0", OTHER = "T0BBBBBBB";
const ON = { SLACK_COMPANY_WORKSPACES: "enabled", COMPANY_SIGNIN: "enabled", STATE_TABLE_NAME: "state", AGENTX_ENV: "staging", SLACK_TEAM_ID: INSTALL };

describe("the notifier's wiring", () => {
  it("is one handler, given the company workspaces once the company factory's inputs are there, whatever the retired switches say (#1614, #1650)", async () => {
    const { notifierFromEnvironment } = await import("../../packages/broker/src/aws/developer-task-notifier.js");
    const made: unknown[] = [];
    const make = (workspaces?: unknown) => { made.push(workspaces); return (async () => ({ batchItemFailures: [] })) as never; };
    notifierFromEnvironment({ ...ON, AGENTX_ENV: "" }, make);
    expect(made).toEqual([undefined]);
    made.length = 0;
    notifierFromEnvironment({ ...ON, COMPANY_SIGNIN: undefined, SLACK_COMPANY_WORKSPACES: undefined }, make);
    expect(made).toHaveLength(1);
    expect(made[0]).toBeDefined();
  });
});

describe("the hosted Slack service", () => {
  async function stores() {
    const db = new FakeDynamoDb();
    const bindings = createSlackWorkspaceBindings({ client: db, tableName: "state" });
    await bindings.bind(B, OTHER, "operator");
    const secrets = new Map([[`agentx/staging/slack-workspaces/${B}/${OTHER}`, JSON.stringify({ botToken: slackTokens("b").bot })]]);
    const send = async (command: { input: { SecretId?: string } }) => {
      const value = secrets.get(command.input.SecretId ?? "");
      if (value === undefined) throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
      return { SecretString: value };
    };
    return { db, bindings, secrets, send };
  }

  it("builds nothing unless it is fully configured (#1614: no switch to turn it off)", () => {
    expect(serviceSlackWorkspacesFromEnvironment({ ...ON, SLACK_COMPANY_WORKSPACES: "disabled", COMPANY_SIGNIN: undefined }, { documentClient: { send: vi.fn() }, secrets: { send: vi.fn() } })).toBeDefined();
    for (const off of [{ STATE_TABLE_NAME: "" }, { AGENTX_ENV: "" }, { SLACK_TEAM_ID: "" }, { SLACK_TEAM_ID: "E0GRID000" }]) {
      expect(serviceSlackWorkspacesFromEnvironment({ ...ON, ...off }, { documentClient: { send: vi.fn() }, secrets: { send: vi.fn() } }), JSON.stringify(off)).toBeUndefined();
    }
  });

  it("agrees with the broker's binding and token readers for every case", async () => {
    const { db, bindings, send } = await stores();
    const service = serviceSlackWorkspacesFromEnvironment(ON, { documentClient: db, secrets: { send } })!;
    const broker = createSlackWorkspaceTokens({ bindings, environment: "staging", readSecret: async (name) => { try { return (await send({ input: { SecretId: name } })).SecretString; } catch { return undefined; } } });
    for (const [company, team] of [[B, OTHER], ["org_aaaaaaaaaaaaaaaaaaaa", OTHER], [B, "T0NOBINDING"], ["bad", OTHER], [B, "bad"]] as const) {
      expect(await service.workspaces.tokenForCompany(company, team), `${company} ${team}`).toBe(await broker.tokenForCompany(company, team));
    }
    expect(await service.workspaces.requireCompany(OTHER)).toBe(B);
    // The broker's strict binding shape: an extra field, or a missing or malformed boundAt, is no binding, as there.
    const row = db.get(`SLACK_TEAM#${OTHER}`, "BINDING")!;
    for (const change of [{ extra: 1 }, { boundAt: undefined }, { boundAt: "yesterday" }, { boundAt: "2026-02-30T00:00:00.000Z" }, { boundAt: "2026-11-17 00:00:00Z" }, { boundBy: "Not An Operator" }]) {
      const changed: Record<string, unknown> = { ...row, ...change };
      for (const [name, value] of Object.entries(changed)) if (value === undefined) delete changed[name];
      db.set(changed);
      await expect(service.workspaces.requireCompany(OTHER), JSON.stringify(change)).rejects.toThrow();
      await expect(bindings.requireCompany(OTHER), JSON.stringify(change)).rejects.toThrow();
    }
    db.set(row);
    await expect(service.workspaces.requireCompany("T0NOBINDING")).rejects.toThrow("This Slack workspace is not available.");
    // A dropped token (#836 leaves {removed:true}) gives none.
    const { secrets } = await stores();
    secrets.set(`agentx/staging/slack-workspaces/${B}/${OTHER}`, JSON.stringify({ removed: true }));
    expect(await serviceSlackWorkspacesFromEnvironment(ON, { documentClient: db, secrets: { send: async (c: { input: { SecretId?: string } }) => ({ SecretString: secrets.get(c.input.SecretId ?? "") }) } })!.workspaces.tokenForCompany(B, OTHER)).toBeUndefined();
  });

  it("keeps the install's team on the install token and gives other teams their own client", async () => {
    const legacyToken = vi.fn(async () => slackTokens("legacy").bot);
    const workspaces = { requireCompany: vi.fn(async () => B), tokenForCompany: vi.fn(async () => slackTokens("b").bot) };
    const clients = createWorkspaceSlackClients({ legacyToken, workspaces, legacyTeamId: INSTALL });
    const own = await clients.forThread({ teamId: INSTALL });
    const other = await clients.forThread({ teamId: OTHER });
    expect(own).not.toBe(other);
    expect(workspaces.requireCompany).toHaveBeenCalledTimes(1);
    expect(workspaces.requireCompany).toHaveBeenCalledWith(OTHER);
    // Without a legacy team (as before), the install's team is a company team too.
    await createWorkspaceSlackClients({ legacyToken, workspaces }).forThread({ teamId: INSTALL });
    expect(workspaces.requireCompany).toHaveBeenCalledWith(INSTALL);
  });
});
