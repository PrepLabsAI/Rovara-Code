// CONNECTORS F1, design test 28 (the replay): recorded Linear deliveries run through the handler AS IT WAS (`tests/support/legacy-linear-webhook.ts`, a verbatim copy) and through the pipeline must give the SAME answer, the SAME calls in the SAME
// order against the store and the SAME events handed on. The corpus covers every branch of the old handler. Linear's own words, logs and call order do not move.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleLinearAppWebhook, type LinearWebhookWiring } from "../../packages/broker/src/aws/linear-app-webhook.js";
import { legacyHandleLinearAppWebhook } from "../support/legacy-linear-webhook.js";

const SECRET = "whsec_replay_only_0123456789";
const CLIENT = "client_replay_1";
const NOW = 1_800_000_000_000;
const sign = (raw: string, secret = SECRET) => createHmac("sha256", secret).update(Buffer.from(raw, "utf8")).digest("hex");
const ORG = "org-1";
const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";

interface Trace { calls: string[]; delivered: unknown[]; unrouted: unknown[]; logs: Array<Record<string, unknown>> }
function wiringFor(options: { taken?: boolean; connected?: "connected" | "needs_reconnect" | "none"; knownWorkspace?: boolean; picks?: Array<{ project: string; teamId: string }>; throwOn?: "takeDelivery" | "deliver" | "companyOfWorkspace" | "app"; issueTeam?: string | undefined; noApp?: true }): { w: LinearWebhookWiring; trace: Trace } {
  const trace: Trace = { calls: [], delivered: [], unrouted: [], logs: [] };
  const connected = options.connected ?? "connected";
  const w: LinearWebhookWiring = {
    connections: {
      takeDelivery: async () => { trace.calls.push("takeDelivery"); if (options.throwOn === "takeDelivery") throw new Error("down"); return options.taken !== true; },
      releaseDelivery: async () => { trace.calls.push("releaseDelivery"); },
      companyOfWorkspace: async (id: string) => { trace.calls.push(`companyOfWorkspace:${id}`); if (options.throwOn === "companyOfWorkspace") throw new Error("down"); return options.knownWorkspace === false ? undefined : COMPANY; },
      connection: async () => { trace.calls.push("connection"); return connected === "none" ? undefined : ({ status: connected, organizationId: ORG } as never); },
      teamPicks: async () => { trace.calls.push("teamPicks"); return (options.picks ?? [{ project: "payments", teamId: "team-1" }]).map((pick) => ({ ...pick })) as never; },
      markRevoked: async (id: string) => { trace.calls.push(`markRevoked:${id}`); return undefined as never; },
    },
    app: async () => { if (options.throwOn === "app") throw new Error("down"); return options.noApp === true ? undefined : { clientId: CLIENT, clientSecret: "cs", webhookSecret: SECRET, redirectUri: "https://example.invalid/cb" }; },
    now: () => NOW,
    deliver: async (event) => { trace.calls.push("deliver"); if (options.throwOn === "deliver") throw new Error("down"); trace.delivered.push(event); },
    issueTeam: async (_company, issueId) => { trace.calls.push(`issueTeam:${issueId}`); return options.issueTeam; },
    deliverUnrouted: async (event) => { trace.calls.push("deliverUnrouted"); trace.unrouted.push(event); },
    log: (entry) => { trace.logs.push(entry); },
  };
  return { w, trace };
}

const envelope = (type: string, action: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type, action, organizationId: ORG, webhookTimestamp: NOW, ...extra });
const issue = (teamId: string | undefined, action = "create") => envelope("Issue", action, { data: { id: "i1", ...(teamId === undefined ? {} : { teamId }) } });
const session = (action: string, issueTeam: string | undefined, client: string | undefined = CLIENT) => envelope("AgentSessionEvent", action, { oauthClientId: client, agentSession: { id: "s1", issue: issueTeam === undefined ? null : { id: "i1", teamId: issueTeam } } });
const comment = (teamId: string | undefined, issueId: string | undefined = "i1") => envelope("Comment", "create", { data: { id: "c1", ...(issueId === undefined ? {} : { issueId }), ...(teamId === undefined ? {} : { issue: { id: issueId, teamId } }) } });

interface Case { name: string; raw: string | undefined; headers?: (raw: string) => Record<string, string>; options?: Parameters<typeof wiringFor>[0] }
const signed = (raw: string) => ({ "linear-signature": sign(raw) });
const CASES: Case[] = [
  { name: "an issue in a picked team", raw: issue("team-1") },
  { name: "an issue updated in a picked team", raw: issue("team-1", "update") },
  { name: "an issue in a team picked by two projects", raw: issue("team-1"), options: { picks: [{ project: "payments", teamId: "team-1" }, { project: "billing", teamId: "TEAM-1" }] } },
  { name: "an issue in a team nobody picked (unrouted)", raw: issue("team-9") },
  { name: "an issue with no team", raw: issue(undefined) },
  { name: "an issue removed (not a bell)", raw: issue("team-1", "remove") },
  { name: "a session created in a picked team", raw: session("created", "team-1") },
  { name: "a session prompted", raw: session("prompted", "team-1") },
  { name: "a session of another app's client", raw: session("created", "team-1", "someone-elses") },
  { name: "a session in an unpicked team (unrouted)", raw: session("created", "team-9") },
  { name: "a session whose issue is null", raw: session("created", undefined) },
  { name: "a comment on a picked team's issue", raw: comment("team-1") },
  { name: "a comment whose team is read from Linear", raw: comment(undefined), options: { issueTeam: "team-1" } },
  { name: "a comment whose team Linear does not say", raw: comment(undefined), options: { issueTeam: undefined } },
  { name: "a comment on an unpicked team (not answered)", raw: comment("team-9") },
  { name: "an unrelated type", raw: envelope("Project", "create") },
  { name: "the app revoked (this app's client)", raw: envelope("OAuthApp", "revoked", { oauthClientId: CLIENT }) },
  { name: "the app revoked (another app's client)", raw: envelope("OAuthApp", "revoked", { oauthClientId: "other" }) },
  { name: "a workspace no company is bound to", raw: issue("team-1"), options: { knownWorkspace: false } },
  { name: "a company whose Linear needs reconnecting", raw: issue("team-1"), options: { connected: "needs_reconnect" } },
  { name: "a company with no connection", raw: issue("team-1"), options: { connected: "none" } },
  { name: "the same delivery again", raw: issue("team-1"), options: { taken: true } },
  { name: "a store that is down at the claim", raw: issue("team-1"), options: { throwOn: "takeDelivery" } },
  { name: "a store that is down at the workspace read", raw: issue("team-1"), options: { throwOn: "companyOfWorkspace" } },
  { name: "a delivery that fails after the claim", raw: issue("team-1"), options: { throwOn: "deliver" } },
  { name: "the app is not set up", raw: issue("team-1"), options: { noApp: true } },
  { name: "the app's settings cannot be read", raw: issue("team-1"), options: { throwOn: "app" } },
  { name: "no signature", raw: issue("team-1"), headers: () => ({}) },
  { name: "a signature over another body", raw: issue("team-1"), headers: () => ({ "linear-signature": sign("other") }) },
  { name: "a stale delivery", raw: JSON.stringify({ type: "Issue", action: "create", organizationId: ORG, webhookTimestamp: NOW - 120_000, data: { teamId: "team-1" } }) },
  { name: "a body that is not JSON", raw: "not json" },
  { name: "no body", raw: undefined },
];

describe("the Linear webhook through the pipeline is the Linear webhook as it was", () => {
  for (const entry of CASES) {
    it(entry.name, async () => {
      const input = (raw: string | undefined, headers: Record<string, string>) => ({ rawBody: raw, headers });
      const headersOf = (raw: string | undefined): Record<string, string> => (entry.headers !== undefined ? entry.headers(raw ?? "") : raw === undefined ? { "linear-signature": sign("") } : signed(raw));
      const old = wiringFor(entry.options ?? {});
      const fresh = wiringFor(entry.options ?? {});
      const was = await legacyHandleLinearAppWebhook(old.w, input(entry.raw, headersOf(entry.raw)));
      const now = await handleLinearAppWebhook(fresh.w, input(entry.raw, headersOf(entry.raw)));
      expect(now).toEqual(was);
      expect(fresh.trace.calls).toEqual(old.trace.calls);
      expect(fresh.trace.delivered).toEqual(old.trace.delivered);
      expect(fresh.trace.unrouted).toEqual(old.trace.unrouted);
      expect(fresh.trace.logs).toEqual(old.trace.logs);
    });
  }
  it("the corpus reaches every kind of answer", async () => {
    const statuses = new Set<number>();
    for (const entry of CASES) {
      const { w } = wiringFor(entry.options ?? {});
      statuses.add((await legacyHandleLinearAppWebhook(w, { rawBody: entry.raw, headers: entry.headers !== undefined ? entry.headers(entry.raw ?? "") : entry.raw === undefined ? { "linear-signature": sign("") } : signed(entry.raw) })).status);
    }
    expect([...statuses].sort()).toEqual([200, 401, 503]);
  });
});
