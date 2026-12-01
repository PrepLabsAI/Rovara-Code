// AI-STORES V3-4 round 4: the broker's read of the host names of a project's own AI address and the company's Coding AI address (GET <gateway>/v1/service/companies/<cid>/projects/<project>/endpoint-hosts,
// signed with the task key). A read that fails, is slow or says anything but a short list of plain host names THROWS in fixed words (the dispatcher then sends the invocation restricted with the base list only).
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { TASK_KEY_PURPOSE, type OrgId } from "@agentx/contracts";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { ENDPOINT_HOSTS_AUDIENCE, ENDPOINT_HOSTS_READ_FAILED, endpointHostsReader } from "../../packages/broker/src/core-host/endpoint-hosts-http.js";
import { gatewayHostsOf } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";

const ORG = "org_endpointhosts0000aaa" as OrgId;
const ISSUER = "https://api.staging.example/v1/auth";
const GATEWAY = "https://gateway.staging.example";
const NOW = 1_800_000_000_000;
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exported = pair.publicKey.export({ format: "jwk" }) as { n: string; e: string };
const KID = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
const signer: TokenSigner = { publicJwk: async () => ({ kty: "RSA", n: exported.n, e: exported.e, kid: KID, alg: "RS256", use: "sig", rovara_purpose: TASK_KEY_PURPOSE }) as never, sign: async (input) => sign("sha256", input, pair.privateKey) };
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;
const reader = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) => endpointHostsReader({ gatewayUrl: GATEWAY, issuer: ISSUER, signer, fetch: fetchImpl, now: () => NOW, ...extra }, ORG);
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const recording = (reply: () => Response | Promise<Response>) => { const seen: Array<{ url: string; init: RequestInit }> = []; return { seen, fetchImpl: vi.fn(async (url: unknown, init?: RequestInit) => { seen.push({ url: String(url), init: init ?? {} }); return reply(); }) as unknown as typeof fetch }; };

describe("the read of a project's own AI address hosts", () => {
  it("asks the gateway for exactly this company and project with a service token of the endpoint-hosts audience, and returns the names", async () => {
    const r = recording(() => answer({ hosts: ["llm.example.com", "coding.example.org"] }));
    expect(await reader(r.fetchImpl)("web-shop")).toEqual(["llm.example.com", "coding.example.org"]);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0]!.url).toBe(`${GATEWAY}/v1/service/companies/${ORG}/projects/web-shop/endpoint-hosts`);
    expect(r.seen[0]!.init).toMatchObject({ method: "GET", redirect: "error" });
    const token = String((r.seen[0]!.init.headers as Record<string, string>)["authorization"]).replace(/^Bearer /u, "");
    const [header, claims] = token.split(".");
    expect(decode(header!)).toMatchObject({ alg: "RS256", typ: "rovara-service+jwt", kid: KID });
    expect(decode(claims!)).toMatchObject({ iss: ISSUER, aud: ENDPOINT_HOSTS_AUDIENCE, cid: ORG });
  });
  it("an empty list is a real answer (the project has no address of its own)", async () => {
    expect(await reader(recording(() => answer({ hosts: [] })).fetchImpl)("web-shop")).toEqual([]);
  });
  it.each([
    ["a refusal", () => answer({ error: {} }, 401)], ["an outage", () => answer({}, 503)], ["not JSON", () => new Response("<html>", { status: 200 })],
    ["no list", () => answer({})], ["a list that is not text", () => answer({ hosts: [1] })], ["an address, not a host", () => answer({ hosts: ["https://llm.example.com/v1"] })],
    ["a name with a port", () => answer({ hosts: ["llm.example.com:443"] })], ["too many", () => answer({ hosts: Array.from({ length: 9 }, (_, i) => `h${String(i)}.example.com`) })],
    ["a body past the limit", () => new Response(JSON.stringify({ hosts: [], pad: "x".repeat(9_000) }), { status: 200 })],
  ])("%s throws in fixed words", async (_name, reply) => {
    await expect(reader(recording(reply).fetchImpl)("web-shop")).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
  });
  it("a fetch that fails or never answers throws in fixed words, in time", async () => {
    await expect(reader(async () => { throw new Error("secret https://x.example"); })("web-shop")).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
    await expect(reader((() => new Promise(() => undefined)) as unknown as typeof fetch, { timeoutMs: 20 })("web-shop")).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
  });
  it("a malformed company or project is refused before anything is signed or sent", async () => {
    const r = recording(() => answer({ hosts: [] }));
    await expect(endpointHostsReader({ gatewayUrl: GATEWAY, issuer: ISSUER, signer, fetch: r.fetchImpl }, "not-a-company")("web-shop")).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
    for (const project of ["", "Web", "a/b", "../x", "a b", "x".repeat(64), "-a"]) await expect(reader(r.fetchImpl)(project), project).rejects.toThrow(ENDPOINT_HOSTS_READ_FAILED);
    expect(r.seen).toEqual([]);
  });
});

describe("the dispatcher's flow option", () => {
  it("is the reader when the deployment gave one, and nothing at all when it did not", () => {
    const read = async () => ["llm.example.com"];
    expect(gatewayHostsOf(read)).toEqual({ companyModelGatewayHosts: read });
    expect(gatewayHostsOf(undefined)).toEqual({});
  });
});
