// MONEY-READ (Batch A, L2): the key mint says WHY a run has no price (W9 1215c and UAT-22 1215d got a 503 "does not know this model's price" and nothing said why), and the likely cause found in the code:
//   - a pinned company's rate-quote read is signed with the company's allowed sources (`srcs`); on a fresh broker process whose capability probe met ONE slow or reset health answer, the pin reader refused (no yes seen
//     yet), the signature was refused, and the price read swallowed that into "no price": a 503 "does not know this model's price" in about 150 ms, while the gateway served the company normally;
//   - now the probe asks a health answer that got NO answer once more (the shared client's rule), and a refused read is reported as `refused` with its reason, never as an unknown price.
// RUN-KEY-RECORD: a task run is created with its "no key yet" record in the same transaction; no other kind of operation is.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { runPriceRead } from "../../packages/broker/src/core-host/run-price-http.js";
import { createGatewaySourcePinProbe, type HealthGet } from "../../packages/broker/src/core-host/gateway-capabilities.js";
import { mintTaskToken, type TaskTokenDescription } from "../../packages/broker/src/core/model-gateway/token.js";
import { priceMissOf, runPriceMiss } from "../../packages/broker/src/core/model-gateway/cx-a/run-price.js";
import { buildOperation } from "../../packages/broker/src/core/task-flow/accept.js";
import { runKeyRecordKey } from "../../packages/broker/src/core/model-gateway/key-issues.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const GATEWAY = "https://gateway.example.test";
const v = claimVector();
const START = v.iat * 1000;
const price = { companyId: A, model: "company-alias", provider: "openrouter", sourceId: "src-1", connectionRevision: "r2", catalogModel: "vendor/model", snapshotHash: "a".repeat(64), snapshotVersion: 7, inputUsdPerMillion: 10, outputUsdPerMillion: 40, cacheWriteUsdPerMillion: 30, cacheReadUsdPerMillion: 2, expiresAt: START + 300_000 };

const mint = (runPrice: () => Promise<unknown>, identity?: TaskTokenDescription["identity"]) => {
  const signing = signingWorld();
  const description: TaskTokenDescription = { companyId: A, project: v.pid, person: v.per!, payer: v.pay, taskId: v.tid, step: v.stp, origin: "app", models: ["company-alias"], ...(identity === undefined ? {} : { identity }) };
  return mintTaskToken({ signer: signing.signer, issuer: v.iss, now: () => START, describer: { describe: async () => description }, runPrice: runPrice as never }, { workspaceId: v.ws, operationId: "op-1", fence: 1 }).then(() => undefined, (error: unknown) => error);
};

describe("a refused key says why (the log line's fields and the 503's words)", () => {
  it("each reason keeps its own words; only a price the gateway does not have says 'does not know this model's price'", async () => {
    const cases: Array<[ReturnType<typeof runPriceMiss>, RegExp]> = [
      [runPriceMiss("not_priced", { status: 200, bodyReason: "missing_price" }), /does not know this model's price/u],
      [runPriceMiss("read_failed", { reason: "timeout" }), /couldn't reach its pricing service/u],
      [runPriceMiss("refused", { reason: "sign_refused" }), /could not confirm the model gateway enforces this company's AI sources/u],
      [runPriceMiss("unusable", { reason: "status", status: 403, bodyReason: "FORBIDDEN" }), /could not use/u],
    ];
    for (const [miss, words] of cases) {
      const error = await mint(async () => miss);
      expect(error, miss.priceMiss).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
      expect((error as Error).message).toMatch(words);
      expect(priceMissOf(error), miss.priceMiss).toMatchObject({ ...miss, model: "company-alias" });
    }
  });

  it("a price for another connection version than the run's model choice is identity_mismatch, with what was expected and what came back", async () => {
    const error = await mint(async () => price, { provider: "openrouter", sourceId: "src-1", connectionRevision: "r1", modelId: "vendor/model" });
    expect(priceMissOf(error)).toMatchObject({ priceMiss: "identity_mismatch", expected: { connectionRevision: "r1" }, got: { connectionRevision: "r2" } });
  });

  it("a price of another company or model, or one that ran out, says so", async () => {
    expect(priceMissOf(await mint(async () => ({ ...price, companyId: "org_bbbbbbbbbbbbbbbbbbbb" })))).toMatchObject({ priceMiss: "other_company" });
    expect(priceMissOf(await mint(async () => ({ ...price, model: "other" })))).toMatchObject({ priceMiss: "other_model", gotModel: "other" });
    expect(priceMissOf(await mint(async () => ({ ...price, expiresAt: START - 1 })))).toMatchObject({ priceMiss: "expired" });
  });
});

describe("the likely 503 cause: a source pin refused on a fresh process, reported as an unknown price", () => {
  it("a rate-quote read whose signature is refused (the pin reader throws) is `refused`, never 'no price', and nothing is sent", async () => {
    const signing = signingWorld();
    let sent = 0;
    const read = runPriceRead({ gatewayUrl: GATEWAY, issuer: v.iss, signer: signing.signer, now: () => START, sourcePin: async () => { throw new Error("source pin: the model gateway has not yet confirmed"); }, fetch: async () => { sent += 1; return new Response("{}"); }, log: () => undefined });
    expect(await read(A, "company-alias")).toMatchObject({ priceMiss: "refused", reason: "sign_refused" });
    expect(sent).toBe(0);
  });

  it("the capability probe asks a health answer that got NO answer once more: one reset on a fresh process no longer reads as 'not confirmed' (so the pin is not refused)", async () => {
    let asked = 0;
    const get: HealthGet = async () => { asked += 1; return asked === 1 ? undefined : { status: 200, body: JSON.stringify({ sourcePin: true }) }; };
    expect(await createGatewaySourcePinProbe({ gatewayUrl: GATEWAY, get, asks: 6, pauseMs: 1, log: () => undefined })()).toBe(true);
    expect(asked).toBe(7);
  });

  it("a gateway task that ANSWERS without the capability is still a no at once (an old task in a rolling deploy): never sent unpinned", async () => {
    let asked = 0;
    const get: HealthGet = async () => { asked += 1; return { status: 200, body: JSON.stringify({ sourcePin: asked !== 2 }) }; };
    expect(await createGatewaySourcePinProbe({ gatewayUrl: GATEWAY, get, asks: 6, pauseMs: 1, log: () => undefined })()).toBe(false);
    expect(asked).toBe(2);
  });
});

describe("a task run is created with its key record", () => {
  const deps = { companyId: A, now: () => new Date(START), newId: () => "op-new", outbox: { stage: (message: { id: string }) => ({ kind: "put", item: { pk: `OUTBOX#${message.id}`, sk: "M" } }) } } as unknown as TaskFlowDeps;
  const workspace = { id: "ws-1", pk: workspaceKey(A, "ws-1").pk, fence: 1, ownerKey: "owner", companyId: A, orgId: A };
  it("in the same transaction as the run, written once, saying no key yet", () => {
    const { items } = buildOperation(deps, { workspace, kind: "task", requestId: "r1", dispatch: { payload: {} } as never });
    const record = items.find((item) => item.kind === "put" && item.item.pk === runKeyRecordKey(A, "op-new").pk);
    expect(record).toMatchObject({ kind: "put", item: { ...runKeyRecordKey(A, "op-new"), entityType: "RUN_KEY_RECORD", companyId: A, operationId: "op-new", state: "no_key", createdWithRun: true }, condition: { op: "notExists" } });
  });
  it("no other kind of operation gets one (a preparation, a publish, a maintenance run makes no model call)", () => {
    for (const kind of ["prepare", "publish", "maintain"] as const) {
      const { items } = buildOperation(deps, { workspace, kind, requestId: "r1", dispatch: { payload: {} } as never });
      expect(items.some((item) => item.kind === "put" && item.item.pk.includes("#RUNKEY#")), kind).toBe(false);
    }
  });
});
