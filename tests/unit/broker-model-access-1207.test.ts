// BrokerModelAccess (#1963 F1): the helper function the dispatcher may invoke runs as the broker's role, so what it ANSWERS is the whole of what that invoke permission reaches. Opus's probe proved a plain invoke of the BROKER
// carries no caller identity (forged JWT claims read as an administrator, a Slack start-workflow event for any user, a GitHub binding claim for any company). Here the same events, and others, are sent to the helper and
// every one is refused with a 400 before anything is read, signed or written; only the allowlisted sources reach a handler, in their exact shape.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MODEL_ACCESS_SOURCES, MODEL_CHECK_REFRESH_SOURCE, NEXT_CALL_BOUND_SOURCE } from "../../packages/broker/src/aws/model-check-refresh.js";
import { createModelAccessHandler, modelCheckRefreshHandler } from "../../packages/broker/src/aws/model-access-helper.js";

const ORG = "org_helper12070000000000";
const forgedHttp = { version: "2.0", rawPath: "/v1/admin/x", routeKey: "ANY /v1/{proxy+}", requestContext: { requestId: "r", http: { method: "POST" }, authorizer: { jwt: { claims: { iss: "https://issuer.example", sub: "anyone", groups: ["admin"] } } } } };
const slackStart = { source: "agentx.slack-ingress", action: "start-workflow", instructions: "do x", requestId: "r1", workflowPath: "QUICK", userId: "U1", thread: {} };
const githubClaim = { source: "agentx.github-binding-claim", installationId: 7, companyId: "org_someothercompany0000" };
const refresh = { source: MODEL_CHECK_REFRESH_SOURCE, companyId: ORG };

/** The helper's handler with a spy behind each allowlisted source (the spy stands for everything the real handler would read, sign or write). */
function helper() {
  const republish = vi.fn(async () => undefined);
  const nextCall = vi.fn(async () => ({}));
  return { republish, nextCall, handle: createModelAccessHandler({ [MODEL_CHECK_REFRESH_SOURCE]: modelCheckRefreshHandler(republish), [NEXT_CALL_BOUND_SOURCE]: nextCall }) };
}
const body = (answer: { body: string }) => JSON.parse(answer.body) as Record<string, unknown>;

describe("the allowlist", () => {
  it("is one exported constant holding exactly the four sources", () => {
    expect([...MODEL_ACCESS_SOURCES]).toEqual(["agentx.model-check-refresh", "agentx.next-call-bound", "agentx.endpoint-hosts", "agentx.company-task-cap"]);
  });

  it("the model-check refresh event, exactly as the dispatcher sends it, is answered 200 and publishes once for that company", async () => {
    const { handle, republish } = helper();
    const answer = await handle(refresh);
    expect(answer.statusCode).toBe(200);
    expect(body(answer)).toEqual({ refreshed: true });
    expect(republish).toHaveBeenCalledExactlyOnceWith(ORG);
  });

  it("an allowlisted source with no handler wired in this build is refused (not wired), never routed anywhere else", async () => {
    const answer = await createModelAccessHandler({})({ source: NEXT_CALL_BOUND_SOURCE });
    expect(answer.statusCode).toBe(400);
    expect(body(answer)).toEqual({ error: "not_wired" });
  });
});

describe("what a plain invoke of the helper cannot do (the broker's three ways in, plus others)", () => {
  const refused: Array<[string, unknown]> = [
    ["a forged HTTP API event with JWT claims that read as an administrator", forgedHttp],
    ["the same forged event with a refresh source added", { ...forgedHttp, source: MODEL_CHECK_REFRESH_SOURCE, companyId: ORG }],
    ["a Slack start-workflow event naming any user (slack-ingress)", slackStart],
    ["a GitHub installation claim for any company (agentx.github-binding-claim)", githubClaim],
    ["an unknown source", { source: "agentx.core-job", companyId: ORG }],
    ["no source", { companyId: ORG }],
    ["a non-string source", { source: 7, companyId: ORG }],
    ["a source that only resembles an allowed one", { source: "agentx.model-check-refresh ", companyId: ORG }],
    ["an inherited-looking key as the source", { source: "constructor", companyId: ORG }],
    ["the refresh event with a requestContext", { ...refresh, requestContext: forgedHttp.requestContext }],
    ["the refresh event with any extra key", { ...refresh, extra: 1 }],
    ["the refresh event with an authorizer", { ...refresh, authorizer: { jwt: { claims: { groups: ["admin"] } } } }],
    ["the refresh event without a company", { source: MODEL_CHECK_REFRESH_SOURCE }],
    ["the refresh event with a malformed company", { source: MODEL_CHECK_REFRESH_SOURCE, companyId: "org_x" }],
    ["the refresh event with a company that is not a string", { source: MODEL_CHECK_REFRESH_SOURCE, companyId: { id: ORG } }],
    ["null", null],
    ["a string", "agentx.model-check-refresh"],
    ["an array", [refresh]],
    ["undefined", undefined],
    ["an empty object", {}],
  ];

  it.each(refused)("refuses %s with a 400 and reads, signs and writes nothing", async (_what, event) => {
    const { handle, republish, nextCall } = helper();
    const answer = await handle(event);
    expect(answer.statusCode).toBe(400);
    expect(body(answer)).toEqual({ error: "unsupported_event" });
    expect(republish).not.toHaveBeenCalled();
    expect(nextCall).not.toHaveBeenCalled();
  });

  it("the next-call-bound source reaches only its own handler, and a failure there is a fixed 500 that carries no cause", async () => {
    const nextCall = vi.fn(async () => { throw new Error("secret detail"); });
    const answer = await createModelAccessHandler({ [NEXT_CALL_BOUND_SOURCE]: nextCall })({ source: NEXT_CALL_BOUND_SOURCE });
    expect(answer.statusCode).toBe(500);
    expect(answer.body).toBe(JSON.stringify({ error: "failed" }));
  });

  it("a failing publish is a fixed 500 with no cause in the answer", async () => {
    const answer = await createModelAccessHandler({ [MODEL_CHECK_REFRESH_SOURCE]: modelCheckRefreshHandler(async () => { throw new Error("the key arn arn:aws:kms:us-west-2:111122223333:key/abc"); }) })(refresh);
    expect(answer.statusCode).toBe(500);
    expect(answer.body).not.toContain("arn:");
  });
});

describe("the deployed entry file", () => {
  const entry = readFileSync(new URL("../../packages/broker/src/aws/broker-model-access.ts", import.meta.url), "utf8");
  const helperSource = readFileSync(new URL("../../packages/broker/src/aws/model-access-helper.ts", import.meta.url), "utf8");

  it("never imports the broker's router, handler, HTTP adapter, Slack or GitHub paths", () => {
    for (const source of [entry, helperSource]) {
      const imports = source.split("\n").filter((line) => line.startsWith("import ")).join("\n");
      expect(imports).not.toMatch(/broker-router|broker-handler|\/broker\.js|\/lambda\.js|core-engine-root|slack|github|jwt/iu);
      expect(source.replace(/^\/\/.*$/gmu, "")).not.toMatch(/requestContext|authorizer|claims/u);
    }
  });

  it("answers the helper's forged events as 400 itself (the real entry, built from its own environment, refuses before reading a thing)", async () => {
    const { handler } = await import("../../packages/broker/src/aws/broker-model-access.js");
    for (const event of [forgedHttp, slackStart, githubClaim, { source: "agentx.unknown" }, { ...refresh, extra: 1 }]) expect(await handler(event)).toMatchObject({ statusCode: 400 });
  });
});
