// COLDSTART-1208: the Slack Lambda's entry answers a signed Slack event from a module graph that holds no contracts schema, so its cold start does not build them.
import { createHmac } from "node:crypto";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { LAMBDA_BUNDLE_OPTIONS } from "../../scripts/lambda-load-check.js";
import { CONTROL_PLANE_LAMBDAS } from "../../scripts/test-deploy.js";
import { createSlackAckHandler, isHandedOffSlackEvent, SLACK_EVENTS_PATH, type HandedOffSlackEvent } from "../../packages/broker/src/aws/slack-ack-handler.js";
import type { HandedOffSlackPress } from "../../packages/broker/src/aws/slack-ack-presses.js";
import { createSlackIngressHandler, parseSlackSecrets, validSignature } from "../../packages/broker/src/aws/slack-ingress.js";
import * as signing from "../../packages/broker/src/aws/slack-signing.js";
import { signedSlackRequest, slackEventEnvelope, slackMentionEvent } from "../support/slack-deliveries.js";

const ENTRY = "packages/broker/src/aws/slack-ack-handler.ts";
const INGRESS = "packages/broker/src/aws/slack-ingress.ts";
const repoRoot = new URL("../../", import.meta.url).pathname;

describe("the Slack Lambda's entry module graph", () => {
  async function graph() {
    const result = await build({ ...LAMBDA_BUNDLE_OPTIONS, entryPoints: [`${repoRoot}${ENTRY}`], absWorkingDir: repoRoot, write: false, metafile: true, sourcemap: false, logLevel: "silent" });
    const inputs = result.metafile.inputs;
    const staticFiles = new Set<string>();
    const dynamicFiles = new Set<string>();
    const queue = [ENTRY];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (staticFiles.has(file)) continue;
      staticFiles.add(file);
      for (const edge of inputs[file]?.imports ?? []) {
        if (edge.kind === "dynamic-import") dynamicFiles.add(edge.path);
        else queue.push(edge.path);
      }
    }
    return { staticFiles: [...staticFiles], dynamicFiles: [...dynamicFiles], total: Object.keys(inputs).length };
  }

  it("holds no contracts schema, no zod and none of the ingress when the entry loads", async () => {
    const { staticFiles, total } = await graph();
    expect(staticFiles.filter((file) => /^packages\/(contracts|code-api|verifier|aws-adapters)\//.test(file))).toEqual([]);
    expect(staticFiles.filter((file) => file.includes("node_modules/zod") || file.includes("node_modules/yaml"))).toEqual([]);
    expect(staticFiles).not.toContain(INGRESS);
    // The repo's own files the entry evaluates at init: the entry, the signing module and the list of buttons it may acknowledge, nothing else.
    expect(staticFiles.filter((file) => !file.startsWith("node_modules/") && !file.startsWith("node:")).sort()).toEqual([ENTRY, "packages/broker/src/aws/slack-ack-presses.ts", "packages/broker/src/aws/slack-signing.ts"]);
    // The whole bundle is about 3000 modules; the ones evaluated at init are the AWS clients and these two files.
    expect(staticFiles.length).toBeLessThan(total / 3);
  });

  it("loads the whole ingress, and only through import()", async () => {
    const { dynamicFiles } = await graph();
    // (The AWS clients import a few of their own optional pieces the same way.)
    expect(dynamicFiles.filter((file) => file.startsWith("packages/"))).toEqual([INGRESS]);
  });

  it("is the entry of the SlackIngress function in test-deploy, which loads the ingress too", () => {
    expect(CONTROL_PLANE_LAMBDAS["slack-ingress"]).toMatchObject({ entry: ENTRY, loadsLater: [INGRESS] });
  });
});

describe("the Slack signing module", () => {
  it("is the one slack-ingress.ts re-exports, so the whole ingress checks the signature the entry checks", () => {
    expect(validSignature).toBe(signing.validSignature);
    expect(parseSlackSecrets).toBe(signing.parseSlackSecrets);
  });
});

const signingSecret = "signing-secret-of-16-or-more";
const NOW_SECONDS = 1_800_000_000;
const now = () => NOW_SECONDS * 1_000;

/** A Slack request to the entry as API Gateway delivers it, signed by the shared builder; `rawBody` signs a body that is not a JSON document. */
function signedRequest(payload: unknown, overrides: { path?: string; secret?: string; nowSeconds?: number; rawBody?: string } = {}) {
  const secret = overrides.secret ?? signingSecret;
  const nowMs = (overrides.nowSeconds ?? NOW_SECONDS) * 1_000;
  const signed = signedSlackRequest(payload, { secret, nowMs });
  let { body, headers } = signed;
  if (overrides.rawBody !== undefined) {
    body = overrides.rawBody;
    const timestamp = String(nowMs / 1000);
    const signatureName = Object.keys(headers).find((name) => name.endsWith("signature"))!;
    headers = { ...headers, [signatureName]: `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}` };
  }
  return { version: "2.0", rawPath: overrides.path ?? SLACK_EVENTS_PATH, headers, body, isBase64Encoded: false };
}

function ack(full: (event: never) => Promise<{ statusCode: number; body?: string }> = async () => ({ statusCode: 200, body: "{}" })) {
  const handOff = vi.fn<(event: HandedOffSlackEvent | HandedOffSlackPress) => Promise<void>>(async () => undefined);
  const loadFull = vi.fn(async () => full);
  const log = vi.fn();
  const handler = createSlackAckHandler({ secrets: async () => ({ signingSecret }), handOff, loadFull, now, log });
  return { handler, handOff, loadFull, log };
}

const mention = slackEventEnvelope("Ev1", "T1", slackMentionEvent({ channel: "C1", user: "U1", ts: "1.1", text: "<@UBOT> hello" }));

describe("the Slack Lambda's entry answering a Slack event", () => {
  it("answers a verified event 200 after handing the signed request untouched to an asynchronous invoke, without loading the ingress", async () => {
    const { handler, handOff, loadFull } = ack();
    const request = signedRequest(mention);
    const response = await handler(request);
    expect(response).toMatchObject({ statusCode: 200 });
    expect(handOff).toHaveBeenCalledTimes(1);
    // The ack time is the reading of the clock the signature was checked at: the copy checks the signature against it.
    expect(handOff.mock.calls[0]![0]).toEqual({ source: "agentx.slack-ack", kind: "event", event: request, ackedAt: now() });
    expect(loadFull).not.toHaveBeenCalled();
  });

  it("answers the url_verification challenge itself, after the signature", async () => {
    const { handler, handOff, loadFull } = ack();
    const response = await handler(signedRequest({ type: "url_verification", challenge: "abc123" }));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body!)).toEqual({ challenge: "abc123" });
    expect(handOff).not.toHaveBeenCalled();
    expect(loadFull).not.toHaveBeenCalled();
  });

  it("refuses a request that fails the signature check, with nothing handed on and nothing loaded", async () => {
    for (const request of [
      signedRequest(mention, { secret: "another-signing-secret-1234" }),
      signedRequest(mention, { nowSeconds: NOW_SECONDS - 301 }),
      { ...signedRequest(mention), headers: {} },
      { ...signedRequest(mention), body: JSON.stringify({ ...mention, event_id: "Ev2" }) },
    ]) {
      const { handler, handOff, loadFull, log } = ack();
      const response = await handler(request);
      expect(response.statusCode).toBe(401);
      expect(handOff).not.toHaveBeenCalled();
      expect(loadFull).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("request.rejected", { reason: "invalid_signature" });
    }
  });

  it("refuses a timestamp that is not plain digits, even with a signature made over it (it would escape the five-minute window)", () => {
    const body = JSON.stringify(mention);
    for (const timestamp of ["NaN", "abc", " 1800000000", "1.8e9", "-1800000000"]) {
      const signature = `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
      expect(validSignature(signingSecret, timestamp, signature, body, now())).toBe(false);
    }
    const timestamp = String(NOW_SECONDS);
    expect(validSignature(signingSecret, timestamp, `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`, body, now())).toBe(true);
  });

  it("checks the signature of a body Slack's gateway sent base64 encoded", async () => {
    const { handler, handOff } = ack();
    const request = signedRequest(mention);
    const response = await handler({ ...request, body: Buffer.from(request.body).toString("base64"), isBase64Encoded: true });
    expect(response.statusCode).toBe(200);
    expect(handOff).toHaveBeenCalledTimes(1);
  });

  it("refuses a signed body that is not JSON", async () => {
    const { handler, handOff } = ack();
    expect((await handler(signedRequest(undefined, { rawBody: "not json" }))).statusCode).toBe(400);
    expect(handOff).not.toHaveBeenCalled();
  });

  it("throws when Lambda did not take the hand-off, so API Gateway answers 5xx and Slack retries", async () => {
    const { handOff, loadFull } = ack();
    const handler = createSlackAckHandler({ secrets: async () => ({ signingSecret }), handOff: async (event) => { await handOff(event); throw new Error("the Slack event was not handed over"); }, loadFull, now });
    await expect(handler(signedRequest(mention))).rejects.toThrow(/not handed over/);
  });

  it("gives a signed notice that is not an event to the whole ingress, as before", async () => {
    const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const { handler, handOff, loadFull } = ack(full);
    const request = signedRequest({ type: "app_rate_limited", team_id: "T1" });
    expect(await handler(request)).toEqual({ statusCode: 200, body: "{}" });
    expect(full).toHaveBeenCalledWith(request, undefined);
    expect(loadFull).toHaveBeenCalledTimes(1);
    expect(handOff).not.toHaveBeenCalled();
  });

  it("gives every other request to the whole ingress untouched: interactivity, the channel API, the other hand-offs", async () => {
    for (const request of [
      signedRequest(mention, { path: "/v1/slack/interactions" }),
      signedRequest(mention, { path: "/v1/slack/channel-events" }),
      signedRequest(mention, { path: "/v1/slack/channel-commands" }),
      { source: "agentx.slack-adapter", kind: "forward", message: {} },
      { workflowStart: true },
    ]) {
      const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
      const { handler, handOff } = ack(full);
      await handler(request, { awsRequestId: "r" });
      expect(full).toHaveBeenCalledWith(request, { awsRequestId: "r" });
      expect(handOff).not.toHaveBeenCalled();
    }
  });
});

describe("the Slack Lambda's entry taking a handed-off event", () => {
  const handedOff = (event: unknown, ackedAt: number = now()) => ({ source: "agentx.slack-ack", kind: "event", event, ackedAt });

  it("recognises only its own hand-off", () => {
    expect(isHandedOffSlackEvent(handedOff({}))).toBe(true);
    // an event is taken only with its ack time: without one, or with one that is not a finite number, the signature would have no time to be checked at
    expect(isHandedOffSlackEvent({ source: "agentx.slack-ack", kind: "event", event: {} })).toBe(false);
    for (const ackedAt of ["1800000000000", Number.NaN, Number.POSITIVE_INFINITY, null]) expect(isHandedOffSlackEvent(handedOff({}, ackedAt as never))).toBe(false);
    expect(isHandedOffSlackEvent({ source: "agentx.slack-adapter", kind: "forward", message: {} })).toBe(false);
    expect(isHandedOffSlackEvent({ source: "agentx.slack-ack", kind: "event" })).toBe(false);
    expect(isHandedOffSlackEvent({ source: "agentx.slack-adapter", kind: "event", event: {} })).toBe(false);
    expect(isHandedOffSlackEvent(null)).toBe(false);
    expect(isHandedOffSlackEvent(signedRequest(mention))).toBe(false);
    // never an API Gateway request, which always carries a requestContext, whatever other fields it has
    expect(isHandedOffSlackEvent({ ...handedOff({}), requestContext: {} })).toBe(false);
    expect(isHandedOffSlackEvent({ ...signedRequest(mention), requestContext: { http: { method: "POST" } }, source: "agentx.slack-ack", kind: "event", event: signedRequest(mention) })).toBe(false);
  });

  it("runs the carried request through the whole ingress with its ack time, which checks its signature again", async () => {
    const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const { handler, handOff } = ack(full);
    const request = signedRequest(mention);
    expect(await handler(handedOff(request))).toEqual({ statusCode: 200, body: "{}" });
    expect(full).toHaveBeenCalledWith(handedOff(request), undefined);
    expect(handOff).not.toHaveBeenCalled();
  });

  it("still takes a hand-off from before events carried an ack time (a deploy leaves some in flight): the bare request, checked against now", async () => {
    const full = vi.fn(async () => ({ statusCode: 200, body: "{}" }));
    const { handler, handOff } = ack(full);
    const request = signedRequest(mention);
    expect(await handler({ source: "agentx.slack-ack", kind: "event", event: request })).toEqual({ statusCode: 200, body: "{}" });
    expect(full).toHaveBeenCalledWith(request, undefined);
    expect(handOff).not.toHaveBeenCalled();
    // never for a request from outside, which API Gateway gives a requestContext: it is the request it is, checked and acknowledged at its own reading of the clock, whatever else it carries
    const outside = { ...request, requestContext: { http: { method: "POST" } }, source: "agentx.slack-ack", kind: "event", event: request, ackedAt: now() + 60_000 };
    const checked = ack();
    expect((await checked.handler(outside)).statusCode).toBe(200);
    expect(checked.loadFull).not.toHaveBeenCalled();
    expect(checked.handOff).toHaveBeenCalledWith({ source: "agentx.slack-ack", kind: "event", event: outside, ackedAt: now() });
  });

  it("trusts nothing on the hand-off alone: the real ingress checks the carried signature and timestamp again", async () => {
    const claimEvent = vi.fn(async () => true);
    const ingress = createSlackIngressHandler({ secrets: async () => ({ signingSecret, botToken: "xoxb-1" }), now, claimEvent } as never);
    // As createAwsSlackHandler gives the ingress a hand-off: the request, with the ack time.
    const full = async (carried: HandedOffSlackEvent) => ingress(carried.event, { ackedAt: carried.ackedAt });
    const handler = createSlackAckHandler({ secrets: async () => ({ signingSecret }), handOff: async () => undefined, loadFull: async () => full, now });
    for (const forged of [
      { ...signedRequest(mention), body: JSON.stringify({ ...mention, event_id: "Ev2" }) },
      signedRequest(mention, { secret: "another-signing-secret-1234" }),
      signedRequest(mention, { nowSeconds: NOW_SECONDS - 301 }),
      { ...signedRequest(mention), headers: {} },
    ]) await expect(handler(handedOff(forged))).rejects.toThrow(/401/);
    expect(claimEvent).not.toHaveBeenCalled();
  });

  it("throws when the ingress answers 5xx, so Lambda runs the event again (Slack's retry, before)", async () => {
    const { handler } = ack(async () => ({ statusCode: 500, body: "{}" }));
    await expect(handler(handedOff(signedRequest(mention)))).rejects.toThrow(/500/);
  });

  it("throws when the ingress refuses the signature it was handed (late or the secret changed), so the lost event reaches the failure queue and its alarm", async () => {
    const { handler } = ack(async () => ({ statusCode: 401, body: "{}" }));
    await expect(handler(handedOff(signedRequest(mention)))).rejects.toThrow(/401/);
  });

  it("returns any other refusal (4xx) without a retry: it would be refused the same way again", async () => {
    const { handler } = ack(async () => ({ statusCode: 400, body: "{}" }));
    expect((await handler(handedOff(signedRequest(mention)))).statusCode).toBe(400);
  });
});
