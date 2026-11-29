// #1690: a worker's model call goes to the install gateway's internal entrance (its internal load balancer, no 30-second limit), trusting the certificate authority the control
// plane sends beside the address, and nothing else. Real TLS on loopback: the "entrance" serves the certificate the install's own custom resource makes
// (tests/support/gateway-tls-cert.ts), the worker's own model-access client reads a fake control plane's answer, and the call goes through the worker's model runtime.
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { MODEL_ACCESS_ADDRESS_CA_HEADER } from "../../packages/contracts/src/index.js";
import { createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { pinnedOriginFetch } from "../../packages/model-runtime/src/pinned-origin-fetch.js";
import { lazyModelProxy, modelAccessSource } from "../../packages/worker/src/model-access.js";
import { parseModelAccess } from "../../packages/worker/src/cx-c/model-access-response.js";
import { mintGatewayTlsCertificate, type GatewayTlsCertificate } from "../support/gateway-tls-cert.js";

const MODEL = "claude-sonnet-4-6";
const HOST = "localhost";
const TASK_KEY = "task-token-for-this-operation";
/** The boot proxy address the worker would use if the answer had no address: the HTTP API in an install. Nothing may reach it here. */
const HTTP_API = "https://http-api.invalid";
const route = { alias: MODEL, api: "anthropic-messages" as const, catalog: MODEL };
/** Node's words for a server certificate no trusted authority signed. */
const CERTIFICATE_REFUSED = /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|SELF_SIGNED_CERT_IN_CHAIN|CERT_SIGNATURE_FAILURE)$/u;

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }); });

interface Entrance { url: string; requests: Array<{ path: string; key: string | undefined }> }

const event = (type: string, data: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** The entrance: answers POST /v1/messages with a stream that takes `seconds` (a ping each second, then the answer). */
async function entrance(certificate: GatewayTlsCertificate, seconds: number): Promise<Entrance> {
  const requests: Entrance["requests"] = [];
  const server = createServer({ key: certificate.key, cert: certificate.cert }, (req: IncomingMessage, res: ServerResponse) => {
    requests.push({ path: (req.url ?? "").split("?")[0] ?? "", key: req.headers["x-api-key"] as string | undefined });
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(event("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }));
    res.write(event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
    let left = seconds;
    const timer = setInterval(() => {
      if (left-- > 0) { res.write(event("ping")); return; }
      clearInterval(timer);
      res.write(event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done after a long call" } }));
      res.write(event("content_block_stop", { index: 0 }));
      res.write(event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } }));
      res.end(event("message_stop"));
    }, 1_000);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((done) => server.listen(0, HOST, done));
  servers.push(server);
  const port = (server.address() as { port: number }).port;
  return { url: `https://${HOST}:${String(port)}`, requests };
}

/** The worker's model access, as main.ts builds it: the boot address, and the control plane's answer (here a fake) for the address, the key and the authority. */
const asked: Array<Record<string, string>> = [];
async function workerRuntime(answer: Record<string, unknown>) {
  const controlPlane: typeof fetch = async (_url, init) => {
    asked.push({ ...(init?.headers as Record<string, string>) });
    return new Response(JSON.stringify({ apiKey: TASK_KEY, expiresAt: Date.now() + 3_600_000, ...answer }), { status: 200 });
  };
  const source = modelAccessSource({ controlPlaneUrl: "https://control-plane.invalid", capability: "capability", fetch: controlPlane });
  const proxy = { ...lazyModelProxy({ baseUrl: HTTP_API, source }), route };
  const runtime = await createConfiguredModelRuntime({ provider: "amazon-bedrock", modelId: MODEL }, { onUsage: () => undefined, proxy });
  return { runtime, model: runtime.getModel("rovara-route", MODEL)! };
}
const ask = { messages: [{ role: "user" as const, content: "Write the module.", timestamp: 1 }] };
const textOf = (message: { content: Array<{ type: string; text?: string }> }) => message.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");

describe("a worker's model call through the gateway's internal entrance (#1690)", () => {
  it("runs longer than 30 seconds, reaches the internal entrance with the task's key, trusts only the sent authority, and completes", async () => {
    const certificate = await mintGatewayTlsCertificate(HOST);
    const gateway = await entrance(certificate, 31);
    const { runtime, model } = await workerRuntime({ baseUrl: gateway.url, caCertificate: certificate.ca });
    const started = Date.now();
    const message = await runtime.completeSimple(model, ask);
    const took = Date.now() - started;
    expect(message.stopReason, (message as { errorMessage?: string }).errorMessage).toBe("stop");
    expect(textOf(message)).toBe("done after a long call");
    expect(took).toBeGreaterThan(30_000);
    expect(gateway.requests).toEqual([{ path: "/v1/messages", key: TASK_KEY }]);
    // The worker said it can trust an address's own authority, so the broker may give it the entrance (an older worker does not, and keeps the HTTP API).
    expect(asked.at(-1)?.[MODEL_ACCESS_ADDRESS_CA_HEADER]).toBe("1");
  }, 90_000);

  it("refuses an entrance whose certificate another authority issued: the certificate check fails and nothing is sent", async () => {
    const trusted = await mintGatewayTlsCertificate(HOST);
    const other = await mintGatewayTlsCertificate(HOST);
    const gateway = await entrance(other, 0);
    const { runtime, model } = await workerRuntime({ baseUrl: gateway.url, caCertificate: trusted.ca });
    const message = await runtime.completeSimple(model, ask);
    expect(message.stopReason).toBe("error");
    expect(gateway.requests).toEqual([]);
    // The refusal is the certificate check itself (the transport under the runtime): verification stays on, and the sent authority is the only one trusted.
    const refusal = await pinnedOriginFetch(gateway.url, trusted.ca, fetch)(`${gateway.url}/v1/messages`, { method: "POST", body: "{}" }).then(() => undefined, (error: unknown) => (error as { cause?: { code?: string } }).cause?.code);
    expect(refusal).toMatch(CERTIFICATE_REFUSED);
    // The same transport with the right authority reaches it.
    expect((await pinnedOriginFetch(gateway.url, other.ca, fetch)(`${gateway.url}/v1/messages`, { method: "POST", body: "{}" })).status).toBe(200);
  }, 60_000);

  it("never trusts the install's certificate without its authority: an answer with no authority is checked against the ordinary trust store and refused", async () => {
    const certificate = await mintGatewayTlsCertificate(HOST);
    const gateway = await entrance(certificate, 0);
    const { runtime, model } = await workerRuntime({ baseUrl: gateway.url });
    const message = await runtime.completeSimple(model, ask);
    expect(message.stopReason).toBe("error");
    expect(gateway.requests).toEqual([]);
    const refusal = await fetch(`${gateway.url}/v1/messages`, { method: "POST", body: "{}" }).then(() => undefined, (error: unknown) => (error as { cause?: { code?: string } }).cause?.code);
    expect(refusal).toMatch(CERTIFICATE_REFUSED);
  }, 60_000);

  it("refuses an answer whose authority is not one CA certificate, or comes with an address that is not https", async () => {
    const certificate = await mintGatewayTlsCertificate(HOST);
    const answer = { baseUrl: "https://internal-gateway.invalid", apiKey: TASK_KEY, expiresAt: Date.now() + 60_000 };
    expect(parseModelAccess({ ...answer, caCertificate: certificate.ca }).caCertificate).toBe(certificate.ca);
    expect(parseModelAccess(answer).caCertificate).toBeUndefined();
    for (const caCertificate of [certificate.cert, "not a certificate", `${certificate.ca}${certificate.ca}`, 7]) {
      expect(() => parseModelAccess({ ...answer, caCertificate }), String(caCertificate).slice(0, 30)).toThrow("something unexpected");
    }
    expect(() => parseModelAccess({ ...answer, baseUrl: "http://127.0.0.1:9", caCertificate: certificate.ca }, undefined, true)).toThrow("something unexpected");
  });
});
