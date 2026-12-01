// AI-STORES V3-4 round 4: the gateway's service read of the host names of a project's own AI address and the company's Coding AI address. Signed with the task key; names only (never a key, a path or the address).
import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { ENDPOINT_HOSTS_AUDIENCE, ENDPOINT_HOSTS_PATH, ENDPOINT_HOSTS_TOKEN_KIND, answerEndpointHosts, endpointHostsOf, type EndpointHostsKeys } from "../../packages/model-gateway/src/endpoint-hosts.js";
import type { ProductSourceResolution } from "../../packages/model-gateway/src/product-keys.js";

const ISS = "https://api.staging.example/v1/auth";
const CID = "org_endpointhosts0000aaa";
const KEY = `sk-${randomBytes(18).toString("hex")}`;
const resolution = (owner: string, id: string): ProductSourceResolution => ({ sourceId: id, owner, provider: "endpoint", caps: { taskMicros: 1, projectMonthMicros: 1 }, versionId: "v1" });
const sealed = (baseUrl: string) => JSON.stringify({ scheme: "openai_compatible", baseUrl, key: KEY, models: [{ name: "m", catalog: { provider: "openai", modelId: "gpt-4.1" } }] });
function keys(project: string | undefined, coding: string | undefined, fail = false): EndpointHostsKeys {
  return {
    resolve: async (_i, _c, p) => (project !== undefined && p === "web-shop" ? resolution("web-shop", "src_p") : undefined),
    learningSource: async () => (coding === undefined ? undefined : resolution("_learning", "src_c")),
    useKey: async (_i, _c, r) => { if (fail) throw new Error("kms down"); return r.sourceId === "src_p" ? (project === undefined ? undefined : sealed(project)) : coding === undefined ? undefined : sealed(coding); },
  };
}
const claims = { iss: ISS, cid: CID, aud: ENDPOINT_HOSTS_AUDIENCE as typeof ENDPOINT_HOSTS_AUDIENCE, jti: "0f8fad5b-d9cb-469f-a165-70867728950e", iat: 1, nbf: 1, exp: 61 };
const call = (k: EndpointHostsKeys, over: { url?: string; method?: string; headers?: Record<string, string>; verified?: typeof claims | undefined } = {}) =>
  answerEndpointHosts({ verify: async () => ("verified" in over ? over.verified : claims), keys: k }, { method: over.method ?? "GET", url: over.url ?? `/v1/service/companies/${CID}/projects/web-shop/endpoint-hosts`, headers: over.headers ?? { authorization: "Bearer token" } });

describe("the host names of a project's own AI addresses", () => {
  it("answers the project's address and the company's Coding AI address as lower-case names, nothing else", async () => {
    const answer = await call(keys("https://LLM.Example.com./v1", "https://coding.example.org/v1"));
    expect(answer).toEqual({ status: 200, body: { hosts: ["coding.example.org", "llm.example.com"] } });
    expect(JSON.stringify(answer)).not.toContain(KEY); expect(JSON.stringify(answer)).not.toContain("/v1");
  });
  it("an internationalised name is answered in its ASCII form, and no source is an empty list", async () => {
    expect((await call(keys("https://bücher.example/v1", undefined))).body).toEqual({ hosts: ["xn--bcher-kva.example"] });
    expect(await call(keys(undefined, undefined))).toEqual({ status: 200, body: { hosts: [] } });
  });
  it("a source that cannot be read is unavailable (the broker fails closed), never an empty list", async () => {
    expect((await call(keys("https://llm.example.com/v1", undefined, true))).status).toBe(503);
    expect((await call({ ...keys("https://llm.example.com/v1", undefined), useKey: async () => "not a connection" })).status).toBe(503);
  });
  it("needs a signed token for this company, a GET, no api key, and a project name of the plain shape", async () => {
    const k = keys("https://llm.example.com/v1", undefined);
    expect((await call(k, { headers: {} })).status).toBe(401);
    expect((await call(k, { headers: { authorization: "Bearer t", "x-api-key": "k" } })).status).toBe(401);
    expect((await call(k, { verified: undefined })).status).toBe(401);
    expect((await call(k, { verified: { ...claims, cid: "org_otherothercompany0000" } })).status).toBe(401);
    expect((await call(k, { method: "POST" })).status).toBe(405);
    expect((await call(k, { url: `/v1/service/companies/${CID}/projects/Web_Shop/endpoint-hosts` })).status).toBe(404);
    expect(ENDPOINT_HOSTS_PATH.test(`/v1/service/companies/${CID}/projects/web-shop/endpoint-hosts?x=1`)).toBe(false);
  });
  it("the token kind takes exactly the service claims with its own audience", () => {
    expect(ENDPOINT_HOSTS_TOKEN_KIND.parse(claims)).toEqual(claims);
    expect(ENDPOINT_HOSTS_TOKEN_KIND.parse({ ...claims, aud: "rovara-model-gateway-rate-quote" })).toBeUndefined();
    expect(ENDPOINT_HOSTS_TOKEN_KIND.parse({ ...claims, extra: 1 })).toBeUndefined();
  });
  it("endpointHostsOf reads the project and the coding source of exactly this company and project", async () => {
    expect(await endpointHostsOf(keys("https://a.example.com/v1", "https://b.example.com/v1"), ISS, CID, "web-shop")).toEqual(["a.example.com", "b.example.com"]);
    expect(await endpointHostsOf(keys("https://a.example.com/v1", "https://b.example.com/v1"), ISS, CID, "another")).toEqual(["b.example.com"]);
  });
});
