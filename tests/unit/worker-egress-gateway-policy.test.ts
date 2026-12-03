// NETWORK-B slice 2: the egress gateway's per-invocation policy, on the real program (loaded as a library, the same text the container runs). Nothing leaves this machine: the host resolver, the DNS-over-HTTPS requests and the
// connections out are replaced here.
import { createRequire } from "node:module";
import dns from "node:dns";
import http from "node:http";
import net, { connect as netConnect, createServer as createNetServer, type Server } from "node:net";
import { createSocket, type Socket as DgramSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Duplex } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EGRESS_GATEWAY_SOURCE } from "../../packages/contracts/src/egress-gateway-source.js";
import { SANDBOX_REGISTRY_DENY, SANDBOX_S3_DENY } from "../../packages/contracts/src/sandbox-deny-domains.js";
import { EGRESS_OPEN_MAX_MS, egressJudge, policyFileOf, type EgressPolicy } from "../../packages/contracts/src/egress-policy.js";

const scratch: string[] = [];
const cleanup: Array<() => Promise<void> | void> = [];
afterAll(async () => { while (scratch.length > 0) await rm(scratch.pop()!, { recursive: true, force: true }); });
afterEach(async () => { while (cleanup.length > 0) await cleanup.pop()!(); });

type Verdict = { allowed: boolean; route?: string; kind?: string; reason?: string };
interface Started { role: string; dns: { udp: DgramSocket; tcp: Server }; tls: Server; plain: Server }
interface Gateway {
  hostAllowed(host: string, role?: string): boolean;
  judge(host: string): Verdict;
  currentPolicy(): { phase: string; hosts: string[] };
  parseDnsAnswer(message: Buffer, id: Buffer, host: string): { addresses: string[]; names: string[] };
  resolvePublic(host: string, route: string): Promise<string[]>;
  dnsAsk(server: { address: string; port: number }, message: Buffer, timeoutMs?: number): Promise<Buffer>;
  blockedAddress(address: string): boolean;
  testLines: Array<Record<string, unknown>>;
  logNow(event: string, fields: Record<string, unknown>, budget?: string): void;
  flushDropped(): void;
  sweep(): void;
  main(): Started[];
}
const NOW = Date.now();
let activeResolvers: Array<{ address: string; port: number }> = [];
const baseConfig = (file: string, extra: Record<string, unknown> = {}) => ({ mode: "host", resolvers: activeResolvers, sandboxDenied: SANDBOX_REGISTRY_DENY, sandboxDeniedS3: SANDBOX_S3_DENY, policyFile: file, nets: { sandbox: "127.0.0.0/8", external: "10.9.9.0/24" }, ...extra });

async function load(config: Record<string, unknown>, environment: Record<string, string> = {}): Promise<Gateway> {
  const directory = await mkdtemp(join(tmpdir(), "gw-policy-"));
  scratch.push(directory);
  const file = join(directory, "program.cjs");
  await writeFile(file, EGRESS_GATEWAY_SOURCE);
  const saved = { ...process.env };
  const keys = ["ROVARA_GW_CONFIG", "ROVARA_GW_LIBRARY", "ROVARA_GW_TLS_PORT", "ROVARA_GW_PLAIN_PORT", "ROVARA_GW_DNS_PORT", "ROVARA_GW_TEST_ADDRESSES", ...Object.keys(environment)];
  Object.assign(process.env, { ROVARA_GW_CONFIG: JSON.stringify(config), ROVARA_GW_LIBRARY: "1", ROVARA_GW_TLS_PORT: "0", ROVARA_GW_PLAIN_PORT: "0", ROVARA_GW_DNS_PORT: "0", ...environment });
  try {
    return createRequire(import.meta.url)(file) as Gateway;
  } finally {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, saved);
  }
}
const folder = async (): Promise<string> => { const d = await mkdtemp(join(tmpdir(), "gw-policy-file-")); scratch.push(d); return d; };
const writePolicy = (file: string, policy: EgressPolicy, now = Date.now()): void => writeFileSync(file, JSON.stringify(policyFileOf(policy, now)));

/** The host resolver, replaced: `answers` maps a name to its addresses, any other name is NXDOMAIN. Returns every name asked. */
function hostResolver(answers: Record<string, string[]>): string[] {
  const asked: string[] = [];
  const original = dns.promises.lookup;
  (dns.promises as { lookup: unknown }).lookup = async (name: string) => {
    asked.push(String(name).toLowerCase());
    const found = answers[String(name).toLowerCase()];
    if (found === undefined) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    return found.map((address) => ({ address, family: 4 }));
  };
  cleanup.push(() => { (dns.promises as { lookup: unknown }).lookup = original; });
  return asked;
}

// ---- the DoH resolvers, replaced
interface Doh { a?: string[]; cname?: string; nx?: boolean; fail?: boolean; wrongId?: boolean; status?: number; delay?: number }
const labelsOf = (name: string): Buffer => Buffer.concat([...name.split(".").map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0])]);
function questionOf(message: Buffer): { name: string; end: number } {
  const labels: string[] = [];
  let offset = 12;
  while (message[offset] !== 0) { labels.push(message.toString("latin1", offset + 1, offset + 1 + message[offset]!)); offset += 1 + message[offset]!; }
  return { name: labels.join("."), end: offset + 5 };
}
function dnsReply(request: Buffer, host: string, answer: Doh, table: Record<string, Doh>): Buffer {
  const { end } = questionOf(request);
  const records: Buffer[] = [];
  const rr = (owner: Buffer, type: number, data: Buffer): Buffer => { const head = Buffer.alloc(10); head.writeUInt16BE(type, 0); head.writeUInt16BE(1, 2); head.writeUInt32BE(60, 4); head.writeUInt16BE(data.length, 8); return Buffer.concat([owner, head, data]); };
  let owner: Buffer = Buffer.from([0xc0, 0x0c]); // the first owner is the question's own name, by pointer
  let current = answer;
  for (let hop = 0; hop < 4 && current.cname !== undefined; hop += 1) {
    records.push(rr(owner, 5, labelsOf(current.cname)));
    owner = labelsOf(current.cname);
    current = table[current.cname] ?? {};
  }
  for (const address of current.a ?? []) records.push(rr(owner, 1, Buffer.from(address.split(".").map(Number))));
  const header = Buffer.from(request.subarray(0, 12));
  header.writeUInt16BE(0x8180 | (answer.nx === true ? 3 : 0), 2);
  header.writeUInt16BE(records.length, 6);
  const reply = Buffer.concat([header, request.subarray(12, end), ...(answer.nx === true ? [] : records)]);
  if (answer.wrongId === true) reply[0] = reply[0]! ^ 0xff;
  return reply;
}
/**
 * The open-phase resolver, replaced by a real DNS server on the loopback (the gateway asks it by UDP, as it asks the Route 53 inbound endpoint): `table` maps a name to what it answers. A name that is not in it is NXDOMAIN, `fail` is SERVFAIL, `delay` holds
 * the answer. Every question is recorded. The gateway's configuration names it through `activeResolvers` (baseConfig).
 */
async function openResolver(table: Record<string, Doh>): Promise<Array<{ host: string; name: string }>> {
  const calls: Array<{ host: string; name: string }> = [];
  const server = createSocket("udp4");
  await new Promise<void>((resolve) => { server.bind(0, "127.0.0.1", () => { resolve(); }); });
  server.on("message", (message, remote) => {
    const asked = questionOf(message).name;
    calls.push({ host: remote.address, name: asked });
    const answer = table[asked] ?? { nx: true };
    setTimeout(() => {
      const reply = answer.fail === true || answer.status !== undefined && answer.status !== 200 ? (() => { const refused = Buffer.from(message.subarray(0, questionOf(message).end)); refused.writeUInt16BE(0x8182, 2); return refused; })() : dnsReply(message, asked, answer, table);
      server.send(reply, remote.port, remote.address);
    }, answer.delay ?? 0);
  });
  activeResolvers = [{ address: "127.0.0.1", port: server.address().port }];
  cleanup.push(() => { activeResolvers = []; server.close(); });
  return calls;
}

function query(name: string, type = 1): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x4321, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([header, labelsOf(name), tail]);
}
const rcode = (reply: Buffer): number => reply.readUInt16BE(2) & 0xf;
const answers = (reply: Buffer): number => reply.readUInt16BE(6);

async function startHost(config: Record<string, unknown>) {
  const gateway = await load(config, { ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }) });
  const started = gateway.main();
  const one = started[0]!;
  cleanup.push(async () => {
    one.dns.udp.close();
    one.dns.tcp.close();
    one.tls.close();
    one.plain.close();
    (one.plain as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  });
  const listening = (server: Server): Promise<number> => new Promise((resolve) => { const done = (): void => resolve((server.address() as AddressInfo).port); if (server.listening) done(); else server.once("listening", done); });
  const bound = (socket: DgramSocket): Promise<number> => new Promise((resolve) => { try { resolve(socket.address().port); } catch { socket.once("listening", () => resolve(socket.address().port)); } });
  return { gateway, udp: await bound(one.dns.udp), tls: await listening(one.tls), plain: await listening(one.plain) };
}
function ask(port: number, message: Buffer): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const timer = setTimeout(() => { socket.close(); resolve(undefined); }, 1500);
    socket.on("message", (reply) => { clearTimeout(timer); socket.close(); resolve(reply); });
    socket.send(message, port, "127.0.0.1");
  });
}
const rcodeOf = async (port: number, name: string): Promise<number> => rcode((await ask(port, query(name)))!);
const settle = (ms = 80): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

const RESTRICTED: EgressPolicy = { phase: "restricted", hosts: ["tools.example.org", "*.corp-cdn.example.net", "assets.s3.us-east-2.amazonaws.com"] };
const OPEN: EgressPolicy = { phase: "open", hosts: [] };

const corpus = [
    "registry.npmjs.org", "github.com", "tools.example.org", "x.tools.example.org", "a.corp-cdn.example.net", "a.b.corp-cdn.example.net", "corp-cdn.example.net", "assets.s3.us-east-2.amazonaws.com", "other.s3.us-east-2.amazonaws.com",
    "s3.us-east-2.amazonaws.com", "x.s3.amazonaws.com", "ghcr.io", "registry-1.docker.io", "123456789012.dkr.ecr.us-west-2.amazonaws.com", "api.openai.com", "api.anthropic.com", "bedrock-runtime.us-west-2.amazonaws.com", "us-east5-aiplatform.googleapis.com",
    "resource.openai.azure.com", "metadata.google.internal", "x.metadata.goog", "instance-data.ec2.internal", "unlisted.example.com", "storage.googleapis.com", "oauth2.googleapis.com", "1.1.1.1", "localhost", "a_b.example.com", "", "2130706433", "openai.azure.com",
  ];

describe("the gateway's judgement mirrors the typed reference", () => {
  it.each<[string, EgressPolicy]>([
    ["restricted with project hosts", RESTRICTED], ["restricted with none", { phase: "restricted", hosts: [] }], ["open", OPEN],
  ])("%s: every name of the corpus gets the same verdict from the program and from egressJudge", async (_label, policy) => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, policy);
    const gateway = await load(baseConfig(file));
    for (const host of corpus) {
      const typed = egressJudge(policy, host);
      const live = gateway.judge(host);
      expect(live.allowed, `${host} allowed`).toBe(typed.allowed);
      if (typed.allowed) expect([live.route, live.kind], `${host} route`).toEqual([typed.route, typed.kind]);
    }
  });
});

describe("the restricted-phase AI block is one setting (RESTRICTED_BLOCKS_AI_PROVIDERS), off today, and the gateway and the reference agree in both states", () => {
  it.each([[false], [true]])("restrictedBlocksAi=%s: the program and egressJudge give the same verdict and reason over the corpus", async (on) => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    // The project lists its own AI address as an allowed host too: the block still wins (AI-STORES V3-4 round 4).
    const policy: EgressPolicy = { phase: "restricted", hosts: ["tools.example.org", "llm.company-gateway.example.org"], blocked: ["llm.company-gateway.example.org"] };
    writePolicy(file, policy);
    const gateway = await load(baseConfig(file, { restrictedBlocksAi: on }));
    for (const host of [...corpus, "llm.company-gateway.example.org", "claude.ai", "metadata.google.internal"]) {
      const typed = egressJudge(policy, host, { restrictedBlocksAi: on });
      const live = gateway.judge(host);
      expect({ allowed: live.allowed, reason: live.reason }, host).toEqual({ allowed: typed.allowed, reason: typed.reason });
    }
    expect(gateway.judge("api.anthropic.com").allowed).toBe(!on);
    // The company's own gateway hosts are refused in every phase, whatever the setting (AI-STORES V3-4 round 4).
    expect(gateway.judge("llm.company-gateway.example.org")).toMatchObject({ allowed: false, reason: "company_gateway" });
    expect(gateway.judge("metadata.google.internal").allowed).toBe(false);
    // The open phase blocks the AI hosts from day one, whatever the setting.
    writePolicy(file, { phase: "open", hosts: [], blocked: ["llm.company-gateway.example.org"] });
    expect(gateway.judge("api.anthropic.com")).toMatchObject({ allowed: false, reason: "ai_provider" });
    expect(gateway.judge("llm.company-gateway.example.org")).toMatchObject({ allowed: false, reason: "company_gateway" });
  });
});

describe("a file the gateway cannot trust is closed, with no project hosts", () => {
  const OPEN_TEXT = (now: number) => JSON.stringify(policyFileOf(OPEN, now));
  it.each<[string, (file: string) => void]>([
    ["missing", () => undefined],
    ["not JSON", (file) => writeFileSync(file, "{nope")],
    ["wrong version", (file) => writeFileSync(file, JSON.stringify({ version: 2, phase: "open", hosts: [], notAfter: NOW + 60_000 }))],
    ["open without an end", (file) => writeFileSync(file, JSON.stringify({ version: 1, phase: "open", hosts: [] }))],
    ["open past its end", (file) => writeFileSync(file, OPEN_TEXT(NOW - EGRESS_OPEN_MAX_MS - 1000))],
    ["open with an end beyond the ceiling", (file) => writeFileSync(file, JSON.stringify({ version: 1, phase: "open", hosts: [], notAfter: NOW + 10 * EGRESS_OPEN_MAX_MS }))],
    ["an unknown phase", (file) => writeFileSync(file, JSON.stringify({ version: 1, phase: "wide-open", hosts: [] }))],
    ["too large", (file) => writeFileSync(file, JSON.stringify({ version: 1, phase: "open", hosts: [], notAfter: NOW + 60_000, pad: "x".repeat(20_000) }))],
    ["a link", (file) => { writeFileSync(`${file}.real`, OPEN_TEXT(NOW)); symlinkSync(`${file}.real`, file); }],
  ])("%s", async (_label, make) => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    make(file);
    const gateway = await load(baseConfig(file));
    expect(gateway.currentPolicy()).toMatchObject({ phase: "restricted" });
    expect(gateway.judge("anything.example.com")).toMatchObject({ allowed: true, route: "host", kind: "base" });
    expect(gateway.hostAllowed("tools.example.org", "sandbox")).toBe(true); // a base name still goes to the host's resolver, which says no
    expect(gateway.judge("tools.example.org").kind).toBe("base");
    expect(gateway.judge("api.openai.com").allowed).toBe(true); // restricted: the AI block is OFF until Product AI stage 3 (RESTRICTED_BLOCKS_AI_PROVIDERS), the host resolver's base list decides
  });

  it("a folder where the file should be, and a gateway with no policy file configured, are closed too", async () => {
    const directory = await folder();
    expect((await load(baseConfig(directory))).currentPolicy().phase).toBe("restricted");
    expect((await load({ mode: "host", sandboxDenied: SANDBOX_REGISTRY_DENY, nets: { sandbox: "127.0.0.0/8", external: "10.9.9.0/24" } })).judge("tools.example.org")).toMatchObject({ kind: "base" });
  });

  it("the hosts of a file are only plain, lower-case names or `*.` and a plain name: the rest of the list is ignored, not the file", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writeFileSync(file, JSON.stringify({ version: 1, phase: "restricted", hosts: ["tools.example.org", "UPPER.example.org", "*", "*.*", "a*.example.org", "1.2.3.4", "*.example.com", 7, "x.*.example.org", "*.localhost"] }));
    const gateway = await load(baseConfig(file));
    expect(gateway.currentPolicy().hosts).toEqual(["tools.example.org", "*.example.com"]);
  });

  it("the worker role is not touched by the policy", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const gateway = await load(baseConfig(file));
    expect(gateway.hostAllowed("ghcr.io", "worker")).toBe(true);
    expect(gateway.hostAllowed("api.openai.com", "worker")).toBe(true);
    expect(gateway.hostAllowed("ghcr.io", "sandbox")).toBe(true); // open: the registry deny does not apply to a sandbox
    writePolicy(file, RESTRICTED);
    expect(gateway.hostAllowed("ghcr.io", "sandbox")).toBe(false);
    expect(gateway.hostAllowed("ghcr.io", "worker")).toBe(true);
  });
});

describe("the name server follows the policy on the very next question", () => {
  it("open: an unlisted name is answered through the gateway's own resolver while the host resolver would refuse it; metadata, AI providers and bad answers are NXDOMAIN", async () => {
    const asked = hostResolver({});
    const calls = await openResolver({
      "download.example.com": { a: ["93.184.216.34"] },
      "to-metadata.example.com": { a: ["169.254.169.254"] },
      "to-private.example.com": { a: ["10.1.2.3"] },
      "mixed.example.com": { a: ["93.184.216.35", "10.1.2.3"] },
      "alias.example.com": { cname: "api.openai.com" },
      "api.openai.com": { a: ["104.18.1.1"] },
      "nowhere.example.com": { nx: true },
    });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const { udp } = await startHost(baseConfig(file));
    const reply = (await ask(udp, query("download.example.com")))!;
    expect(rcode(reply)).toBe(0);
    expect(answers(reply)).toBe(1);
    expect([...reply.subarray(reply.length - 4)]).toEqual([127, 0, 0, 1]);
    for (const name of ["to-metadata.example.com", "to-private.example.com", "mixed.example.com", "alias.example.com", "nowhere.example.com"]) expect(await rcodeOf(udp, name), name).toBe(3);
    for (const name of ["api.openai.com", "bedrock-runtime.us-east-1.amazonaws.com", "metadata.google.internal", "x.metadata.goog", "resource.openai.azure.com"]) expect(await rcodeOf(udp, name), name).toBe(3);
    // The blocked names were never looked up anywhere: the policy refuses them first.
    expect(calls.map((call) => call.name)).not.toContain("metadata.google.internal");
    expect(calls.map((call) => call.name)).not.toContain("bedrock-runtime.us-east-1.amazonaws.com");
    // Only the configured open-phase resolver was asked, and only for the names that passed the policy.
    expect(new Set(calls.map((call) => call.host))).toEqual(new Set(["127.0.0.1"]));
    expect(asked.filter((name) => name === "metadata.google.internal")).toEqual([]);
  });

  it("restricted: a project host and a wildcard subdomain go through the gateway's resolver, an unlisted name does not, and the base names are the host resolver's alone", async () => {
    const asked = hostResolver({ "registry.npmjs.org": ["104.16.1.1"] });
    const calls = await openResolver({ "tools.example.org": { a: ["198.51.101.7"] }, "a.corp-cdn.example.net": { a: ["198.51.101.8"] }, "unlisted.example.com": { a: ["93.184.216.34"] }, "corp-cdn.example.net": { a: ["198.51.101.9"] } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, RESTRICTED);
    const { udp } = await startHost(baseConfig(file));
    expect(await rcodeOf(udp, "tools.example.org")).toBe(0);
    expect(await rcodeOf(udp, "a.corp-cdn.example.net")).toBe(0);
    expect(await rcodeOf(udp, "registry.npmjs.org")).toBe(0);
    // Not on the list, not on the base list: the host resolver says no, and the gateway's own resolver is never asked (no way round the VPC firewall for an unlisted name).
    expect(await rcodeOf(udp, "unlisted.example.com")).toBe(3);
    // The bare domain of a wildcard is not covered.
    expect(await rcodeOf(udp, "corp-cdn.example.net")).toBe(3);
    expect(calls.map((call) => call.name).sort()).toEqual(["a.corp-cdn.example.net", "tools.example.org"]);
    expect(asked).toContain("registry.npmjs.org");
    expect(asked).not.toContain("tools.example.org");
    // The registries stay refused whatever a project lists.
    writePolicy(file, { phase: "restricted", hosts: ["ghcr.io"] });
    expect(await rcodeOf(udp, "ghcr.io")).toBe(3);
  });

  it("the switch is immediate: the next question after the file changes is judged under the new policy, both ways", async () => {
    hostResolver({});
    await openResolver({ "download.example.com": { a: ["93.184.216.34"] }, "tools.example.org": { a: ["198.51.101.7"] } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const { udp } = await startHost(baseConfig(file));
    expect(await rcodeOf(udp, "download.example.com")).toBe(0);
    writePolicy(file, RESTRICTED);
    expect(await rcodeOf(udp, "download.example.com")).toBe(3);
    expect(await rcodeOf(udp, "tools.example.org")).toBe(0);
    writePolicy(file, OPEN);
    expect(await rcodeOf(udp, "download.example.com")).toBe(0);
    writeFileSync(file, "garbage");
    expect(await rcodeOf(udp, "download.example.com")).toBe(3);
  });

  it("a resolver that cannot be reached falls back to the host's resolver, which can only be stricter; a lying reply is refused", async () => {
    const asked = hostResolver({ "base.example.com": ["93.184.216.40"] });
    await openResolver({ "base.example.com": { fail: true }, "wrong.example.com": { wrongId: true, a: ["93.184.216.41"] }, "bad.example.com": { status: 503 } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const { udp } = await startHost(baseConfig(file));
    expect(await rcodeOf(udp, "base.example.com")).toBe(0);
    expect(asked).toContain("base.example.com");
    expect(await rcodeOf(udp, "wrong.example.com")).toBe(3);
    expect(await rcodeOf(udp, "bad.example.com")).toBe(3);
  });

  it("without any resolver configured of its own the open phase still never opens metadata", async () => {
    hostResolver({ "tricky.example.com": ["169.254.169.254"], "ok.example.com": ["93.184.216.34"] });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const { udp } = await startHost(baseConfig(file, { resolvers: [] }));
    expect(await rcodeOf(udp, "tricky.example.com")).toBe(3);
    expect(await rcodeOf(udp, "ok.example.com")).toBe(0);
  });
});

// INFRA-BETA-1130: on beta, every base name a restricted task asked timed out ("temporary failure in name resolution"; nothing reached the VPC resolver): getaddrinfo in the gateway container goes through Docker's embedded resolver, which
// did not forward. With the stage's `hostResolvers` the gateway asks the VPC resolver itself, with its own DNS client, as it asks the open-phase resolver.
describe("the host route asks the host's resolvers with the program's own DNS client (INFRA-BETA-1130)", () => {
  /** A stand-in VPC resolver on the loopback: `table` as openResolver's; `silent` never answers. Records every name asked. */
  async function vpcResolver(table: Record<string, Doh>, silent = false): Promise<{ address: string; port: number; asked: string[] }> {
    const asked: string[] = [];
    const server = createSocket("udp4");
    await new Promise<void>((resolve) => { server.bind(0, "127.0.0.1", () => { resolve(); }); });
    server.on("message", (message, remote) => {
      const name = questionOf(message).name;
      asked.push(name);
      if (silent) return;
      server.send(dnsReply(message, name, table[name] ?? { nx: true }, table), remote.port, remote.address);
    });
    cleanup.push(() => { server.close(); });
    return { address: "127.0.0.1", port: server.address().port, asked };
  }

  it("restricted: an allowed base name is answered by the VPC resolver, its NXDOMAIN is refused, and getaddrinfo is never used", async () => {
    const getaddrinfo = hostResolver({ "pypi.org": ["151.101.0.223"] });
    const vpc = await vpcResolver({ "files.pythonhosted.org": { a: ["151.101.1.63"] } });
    const gate = await openResolver({ "files.pythonhosted.org": { a: ["10.43.9.9"] }, "unlisted.example.com": { a: ["93.184.216.34"] } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [] });
    const { udp } = await startHost(baseConfig(file, { hostResolvers: [{ address: vpc.address, port: vpc.port }] }));
    expect(await rcodeOf(udp, "files.pythonhosted.org")).toBe(0);
    // The DNS firewall's refusal (NXDOMAIN at the VPC resolver) stays a refusal.
    expect(await rcodeOf(udp, "unlisted.example.com")).toBe(3);
    expect(vpc.asked).toEqual(["files.pythonhosted.org", "unlisted.example.com"]);
    expect(getaddrinfo).toEqual([]);
    // In the restricted phase a base name never goes to the open-phase resolver.
    expect(gate.map((call) => call.name)).toEqual([]);
  });

  it("a VPC resolver that does not answer is a refusal within the client's wait, not a hang", async () => {
    hostResolver({ "pypi.org": ["151.101.0.223"] });
    const vpc = await vpcResolver({}, true);
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [] });
    const { udp } = await startHost(baseConfig(file, { hostResolvers: [{ address: vpc.address, port: vpc.port }] }));
    const started = Date.now();
    const reply = await new Promise<Buffer | undefined>((resolve) => {
      const socket = createSocket("udp4");
      const timer = setTimeout(() => { socket.close(); resolve(undefined); }, 6000);
      socket.on("message", (message) => { clearTimeout(timer); socket.close(); resolve(message); });
      socket.send(query("pypi.org"), udp, "127.0.0.1");
    });
    expect(reply).toBeDefined();
    expect(rcode(reply!)).toBe(3);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(vpc.asked).toEqual(["pypi.org"]);
  });

  it("review 7: through the host resolvers, an alias to a metadata name and an answer in a private range are refused", async () => {
    hostResolver({});
    const vpc = await vpcResolver({ "meta-alias.example.com": { cname: "metadata.google.internal" }, "metadata.google.internal": { a: ["169.254.169.254"] }, "inside.example.com": { a: ["10.42.7.7"] } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [] });
    const { udp } = await startHost(baseConfig(file, { hostResolvers: [{ address: vpc.address, port: vpc.port }] }));
    expect(await rcodeOf(udp, "meta-alias.example.com")).toBe(3);
    expect(await rcodeOf(udp, "inside.example.com")).toBe(3);
  });

  it("review 7: a running gateway keeps only plain, non-loopback IPv4 entries of hostResolvers (behaviour, not text)", async () => {
    // Library mode honours the object form; the string form is what a running gateway gets. Loopback and non-addresses are dropped: with none left, the host route is getaddrinfo (asked here).
    const asked = hostResolver({ "pypi.org": ["151.101.0.223"] });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [] });
    const { udp } = await startHost(baseConfig(file, { hostResolvers: ["127.0.0.53", "not-an-address", "10.1.2.3.4"] }));
    expect(await rcodeOf(udp, "pypi.org")).toBe(0);
    expect(asked).toEqual(["pypi.org"]);
  });

  it("review 2: past the cap of upstream lookups in flight, a question is answered SERVFAIL at once", async () => {
    hostResolver({});
    const vpc = await vpcResolver({}, true);
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [] });
    const { udp } = await startHost(baseConfig(file, { hostResolvers: [{ address: vpc.address, port: vpc.port }], limits: { lookupsMax: 1 } }));
    const slow = ask(udp, query("first.example.com"));
    await settle(50);
    const busy = await ask(udp, query("second.example.com"));
    expect(busy).toBeDefined();
    expect(rcode(busy!)).toBe(2);
    await slow;
  });

  // Review of #1782, finding 7: the IPv4 and loopback rules, by behaviour. A string entry is a plain IPv4 address on port 53, and any 127.x address is dropped (a container's loopback is no resolver). An entry that survives is asked, never getaddrinfo.
  it("review 7: every 127.x entry is dropped, so with nothing left the host route is getaddrinfo", async () => {
    const asked = hostResolver({ "pypi.org": ["151.101.0.223"] });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [] });
    const { udp } = await startHost(baseConfig(file, { hostResolvers: ["127.0.0.1", "127.8.8.8", "127.0.0.53"] }));
    expect(await rcodeOf(udp, "pypi.org")).toBe(0);
    expect(asked).toEqual(["pypi.org"]);
  });

  it("review 7: a plain non-loopback IPv4 entry is kept and asked (on port 53), and getaddrinfo is not used even when it does not answer", async () => {
    const asked = hostResolver({ "pypi.org": ["151.101.0.223"] });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [] });
    // TEST-NET-1: nothing answers, so the name is refused within the client's wait; a dropped entry would have sent the name to getaddrinfo (asked above) and answered it.
    const { udp } = await startHost(baseConfig(file, { hostResolvers: ["127.0.0.1", "192.0.2.53"] }));
    const reply = await new Promise<Buffer | undefined>((resolve) => {
      const socket = createSocket("udp4");
      const timer = setTimeout(() => { socket.close(); resolve(undefined); }, 6000);
      socket.on("message", (message) => { clearTimeout(timer); socket.close(); resolve(message); });
      socket.send(query("pypi.org"), udp, "127.0.0.1");
    });
    expect(reply).toBeDefined();
    expect(rcode(reply!)).toBe(3);
    expect(asked).toEqual([]);
  });

  it("review 7: the object form of an entry (its own port) is honoured only when the program is loaded as a library", () => {
    // Behaviour of the production path cannot be started here (it binds 53, 80 and 443); the one line that decides it is checked.
    expect(EGRESS_GATEWAY_SOURCE).toContain("if (QUIET && entry && typeof entry === \"object\"");
  });
});

// INFRA-BETA-1130 (CI run 46582496643): an unhandled ERR_SOCKET_DGRAM_NOT_RUNNING after a lookup was cut short. The UDP client must settle once and never throw, whatever order the timer, a late answer and a failed send come in.
describe("the gateway's UDP DNS client survives every race (INFRA-BETA-1130)", () => {
  const caught: unknown[] = [];
  const onError = (error: unknown): void => { caught.push(error); };
  const watch = (): void => { caught.length = 0; process.on("uncaughtException", onError); process.on("unhandledRejection", onError); cleanup.push(() => { process.off("uncaughtException", onError); process.off("unhandledRejection", onError); }); };

  it("a late answer after the timeout is ignored: the lookup is refused once and nothing is thrown", async () => {
    watch();
    const gateway = await load(baseConfig(join(await folder(), "egress-policy.json")));
    const server = createSocket("udp4");
    await new Promise<void>((resolve) => { server.bind(0, "127.0.0.1", () => { resolve(); }); });
    server.on("message", (message, remote) => { setTimeout(() => { try { server.send(dnsReply(message, questionOf(message).name, { a: ["93.184.216.34"] }, {}), remote.port, remote.address); } catch { /* closed */ } }, 150); });
    cleanup.push(() => { server.close(); });
    await expect(gateway.dnsAsk({ address: "127.0.0.1", port: server.address().port }, query("late.example.com"), 30)).rejects.toThrow("unreachable");
    await settle(300);
    expect(caught).toEqual([]);
  });

  it("the name server closed while a slow lookup is still running: the late answer is dropped, nothing is thrown (the CI unhandled rejection)", async () => {
    watch();
    hostResolver({});
    await openResolver({ "slow.example.com": { a: ["93.184.216.34"], delay: 300 } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const gateway = await load(baseConfig(file), { ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }) });
    const one = gateway.main()[0]!;
    cleanup.push(async () => { one.dns.tcp.close(); one.tls.close(); one.plain.close(); });
    const port = await new Promise<number>((resolve) => { try { resolve(one.dns.udp.address().port); } catch { one.dns.udp.once("listening", () => resolve(one.dns.udp.address().port)); } });
    const client = createSocket("udp4");
    client.send(query("slow.example.com"), port, "127.0.0.1");
    await settle(50);
    one.dns.udp.close();
    await settle(600);
    client.close();
    expect(caught).toEqual([]);
  });

  it("a send that fails after the timeout already closed the socket throws nothing (the close-twice crash)", async () => {
    watch();
    const gateway = await load(baseConfig(join(await folder(), "egress-policy.json")));
    // Port 0 makes the send fail in its callback; a zero timeout closes the socket first.
    await expect(gateway.dnsAsk({ address: "127.0.0.1", port: 0 }, query("x.example.com"), 0)).rejects.toThrow("unreachable");
    await settle(100);
    expect(caught).toEqual([]);
  });
});

describe("the DNS answer reader", () => {
  it("follows only the alias chain that starts at the name asked, and names every step", async () => {
    const gateway = await load(baseConfig("/nonexistent"));
    const request = query("a.example.com");
    const table: Record<string, Doh> = { "a.example.com": { cname: "b.example.net" }, "b.example.net": { a: ["93.184.216.34", "93.184.216.35"] } };
    const reply = dnsReply(request, "a.example.com", table["a.example.com"]!, table);
    expect(gateway.parseDnsAnswer(reply, request.subarray(0, 2), "a.example.com")).toEqual({ addresses: ["93.184.216.34", "93.184.216.35"], names: ["a.example.com", "b.example.net"] });
    expect(() => gateway.parseDnsAnswer(reply, Buffer.from([0, 0]), "a.example.com")).toThrow("bad_answer");
    expect(() => gateway.parseDnsAnswer(Buffer.from([1, 2, 3]), request.subarray(0, 2), "a.example.com")).toThrow("bad_answer");
    const loop = Buffer.from(reply);
    loop[loop.length - 1] = 0xff;
    expect(() => gateway.parseDnsAnswer(loop.subarray(0, loop.length - 3), request.subarray(0, 2), "a.example.com")).toThrow();
  });

  it("refuses every metadata address in any spelling, and an address that is not public", async () => {
    const gateway = await load(baseConfig("/nonexistent"));
    for (const address of ["169.254.169.254", "169.254.170.2", "fd00:ec2::254", "::ffff:169.254.169.254", "100.100.100.200", "10.0.0.1", "127.0.0.1", "::1", "garbage"]) expect(gateway.blockedAddress(address), address).toBe(true);
    for (const address of ["93.184.216.34", "8.8.8.8"]) expect(gateway.blockedAddress(address), address).toBe(false);
  });
});

describe("a tunnel opened under the open phase does not outlive it", () => {
  /** A TLS ClientHello for this server name. */
  function helloFor(servername: string): Promise<Buffer> {
    return new Promise((resolve) => {
      const server = createNetServer((socket) => { socket.once("data", (data) => { resolve(data); socket.destroy(); server.close(); }); }).listen(0, "127.0.0.1", () => {
        const client = tlsConnect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, rejectUnauthorized: false, servername });
        client.on("error", () => undefined);
      });
    });
  }
  /** Connections out are replaced by a socket that stays open and records where the gateway dialled. */
  function fakeUpstream(): Array<{ host: string; port: number }> {
    const dialed: Array<{ host: string; port: number }> = [];
    const original = net.connect;
    (net as { connect: unknown }).connect = (options: { host: string; port: number }, ...rest: unknown[]) => {
      if (options.host === "127.0.0.1") return (original as (...args: unknown[]) => net.Socket)(options, ...rest);
      dialed.push({ host: options.host, port: options.port });
      class Fake extends Duplex { setTimeout(): this { return this; } override _read(): void { /* nothing to read */ } override _write(_chunk: unknown, _encoding: unknown, done: () => void): void { done(); } }
      const fake = new Fake();
      setImmediate(() => fake.emit("connect"));
      return fake;
    };
    cleanup.push(() => { (net as { connect: unknown }).connect = original; });
    return dialed;
  }
  const open = (port: number, hello: Buffer): Promise<{ socket: net.Socket; closed: Promise<number> }> => new Promise((resolve) => {
    const started = Date.now();
    const socket = netConnect({ host: "127.0.0.1", port }, () => socket.write(hello));
    // The close is listened for from the start: a refusal closes the connection at once.
    const closed = new Promise<number>((done) => { socket.on("close", () => { done(Date.now() - started); }); });
    socket.on("error", () => undefined);
    setTimeout(() => resolve({ socket, closed }), 200);
  });

  it("an open tunnel is cut within a second of the policy closing, a project host's tunnel survives it until it is no longer listed, a base name's is never judged", async () => {
    hostResolver({ "registry.npmjs.org": ["104.16.1.1"] });
    await openResolver({ "download.example.com": { a: ["93.184.216.34"] }, "tools.example.org": { a: ["198.51.101.7"] } });
    const dialed = fakeUpstream();
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "open", hosts: ["tools.example.org"] });
    const { tls } = await startHost(baseConfig(file));
    const download = await open(tls, await helloFor("download.example.com"));
    const tools = await open(tls, await helloFor("tools.example.org"));
    expect(dialed.map((entry) => entry.host).sort()).toEqual(["198.51.101.7", "93.184.216.34"]);
    expect([download.socket.destroyed, tools.socket.destroyed]).toEqual([false, false]);
    writePolicy(file, { phase: "restricted", hosts: ["tools.example.org"] });
    expect(await Promise.race([download.closed, settle(1500).then(() => -1)])).toBeGreaterThanOrEqual(0);
    expect(download.socket.destroyed).toBe(true);
    expect(tools.socket.destroyed).toBe(false);
    // A base name opened under the restricted policy is the host resolver's alone: the policy never cuts it.
    const base = await open(tls, await helloFor("registry.npmjs.org"));
    writePolicy(file, { phase: "restricted", hosts: [] });
    expect(await Promise.race([tools.closed, settle(1500).then(() => -1)])).toBeGreaterThanOrEqual(0);
    expect(base.socket.destroyed).toBe(false);
    base.socket.destroy();
  });

  it("a new connection after the switch is refused at the hello, with nothing dialled", async () => {
    hostResolver({});
    await openResolver({ "download.example.com": { a: ["93.184.216.34"] } });
    const dialed = fakeUpstream();
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, RESTRICTED);
    const { tls } = await startHost(baseConfig(file));
    const refused = await open(tls, await helloFor("download.example.com"));
    expect(await Promise.race([refused.closed, settle(1500).then(() => -1)])).toBeGreaterThanOrEqual(0);
    expect(dialed).toEqual([]);
  });
});

describe("a connection that is being set up while the policy changes is judged again before its first byte (round 2, F1)", () => {
  function helloFor(servername: string): Promise<Buffer> {
    return new Promise((resolve) => {
      const server = createNetServer((socket) => { socket.once("data", (data) => { resolve(data); socket.destroy(); server.close(); }); }).listen(0, "127.0.0.1", () => {
        const client = tlsConnect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, rejectUnauthorized: false, servername });
        client.on("error", () => undefined);
      });
    });
  }
  /** Connections out are replaced by a socket that records what was written to it. */
  function fakeUpstream(): { dialed: string[]; written: Buffer[] } {
    const seen = { dialed: [] as string[], written: [] as Buffer[] };
    const original = net.connect;
    (net as { connect: unknown }).connect = (options: { host: string; port: number }, ...rest: unknown[]) => {
      if (options.host === "127.0.0.1") return (original as (...args: unknown[]) => net.Socket)(options, ...rest);
      seen.dialed.push(options.host);
      class Fake extends Duplex { setTimeout(): this { return this; } override _read(): void { /* nothing to read */ } override _write(chunk: Buffer, _encoding: unknown, done: () => void): void { seen.written.push(Buffer.from(chunk)); done(); } }
      const fake = new Fake();
      setImmediate(() => fake.emit("connect"));
      return fake;
    };
    cleanup.push(() => { (net as { connect: unknown }).connect = original; });
    return seen;
  }

  it("TLS: the name is resolved slowly under `open`, the policy closes meanwhile: the hello is never sent upstream and the client is cut", async () => {
    hostResolver({});
    await openResolver({ "slow.example.com": { a: ["93.184.216.34"], delay: 400 } });
    const seen = fakeUpstream();
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const { tls } = await startHost(baseConfig(file));
    const hello = await helloFor("slow.example.com");
    const closed = await new Promise<number>((resolve) => {
      const started = Date.now();
      const socket = netConnect({ host: "127.0.0.1", port: tls }, () => socket.write(hello));
      socket.on("close", () => { resolve(Date.now() - started); });
      socket.on("error", () => undefined);
      setTimeout(() => { writePolicy(file, RESTRICTED); }, 100);
      setTimeout(() => { socket.destroy(); resolve(-1); }, 3000).unref();
    });
    expect(closed).toBeGreaterThanOrEqual(0);
    expect(seen.written).toEqual([]);
  });

  it("port 80: a request judged under `open` whose lookup finishes after the policy closed is refused, and nothing is sent to the name", async () => {
    hostResolver({});
    await openResolver({ "slow.example.com": { a: ["93.184.216.34"], delay: 400 } });
    const requested: unknown[] = [];
    const original = http.request;
    (http as { request: unknown }).request = (...args: unknown[]) => { requested.push(args[0]); return original(...(args as Parameters<typeof original>)); };
    cleanup.push(() => { (http as { request: unknown }).request = original; });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const { plain } = await startHost(baseConfig(file));
    setTimeout(() => { writePolicy(file, RESTRICTED); }, 100);
    const status = await new Promise<number | undefined>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: plain }, () => socket.write("POST / HTTP/1.1\r\nHost: slow.example.com\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret"));
      let text = "";
      socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
      socket.on("error", () => undefined);
      socket.on("close", () => { resolve(Number(/^HTTP\/1\.1 (\d{3})/u.exec(text)?.[1]) || undefined); });
      setTimeout(() => socket.destroy(), 3000).unref();
    });
    expect(status).toBe(403);
    expect(requested.filter((entry) => (entry as { host?: string } | undefined)?.host === "93.184.216.34")).toEqual([]);
  });
});

describe("the company's own model gateway hosts (blocked list of the policy) and the lease", () => {
  const WITH_GATEWAY: EgressPolicy = { phase: "open", hosts: [], blocked: ["llm.company-gateway.example.org"] };
  it("the open phase refuses the hosts the policy names, the program and the typed reference agree, and restricted ignores them", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, WITH_GATEWAY);
    const gateway = await load(baseConfig(file));
    for (const host of ["llm.company-gateway.example.org", "other.example.com", "claude.ai", "api.openai.com"]) expect(gateway.judge(host).allowed, host).toBe(egressJudge(WITH_GATEWAY, host).allowed);
    expect(gateway.judge("llm.company-gateway.example.org").allowed).toBe(false);
    expect(gateway.judge("other.example.com").allowed).toBe(true);
    // Odd entries are ignored, not the file.
    writeFileSync(file, JSON.stringify({ ...policyFileOf(WITH_GATEWAY, Date.now()), blocked: ["UPPER.example.org", "*.example.org", 5, "llm.company-gateway.example.org"] }));
    expect(gateway.judge("llm.company-gateway.example.org").allowed).toBe(false);
    expect(gateway.judge("upper.example.org").allowed).toBe(true);
  });

  it("an open policy is a lease: ninety seconds, and a file written for longer reads as restricted", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    const gateway = await load(baseConfig(file));
    writeFileSync(file, JSON.stringify({ version: 1, phase: "open", hosts: [], notAfter: Date.now() + 60_000 }));
    expect(gateway.currentPolicy().phase).toBe("open");
    writeFileSync(file, JSON.stringify({ version: 1, phase: "open", hosts: [], notAfter: Date.now() - 1 }));
    expect(gateway.currentPolicy().phase).toBe("restricted");
    writeFileSync(file, JSON.stringify({ version: 1, phase: "open", hosts: [], notAfter: Date.now() + 3 * 60 * 60 * 1000 }));
    expect(gateway.currentPolicy().phase).toBe("restricted");
    expect(EGRESS_OPEN_MAX_MS).toBe(90_000);
  });
});

describe("AI providers are refused in every phase, with a reason (owner Q2), and the other ports answer with words (owner Q5)", () => {
  it("restricted (with the setting on) refuses metadata, AI providers and the company's gateway hosts, with the reason a person can read", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: ["tools.example.org"], blocked: ["llm.company-gateway.example.org"] });
    const gateway = await load(baseConfig(file, { restrictedBlocksAi: true }));
    expect(gateway.judge("api.anthropic.com")).toMatchObject({ allowed: false, reason: "ai_provider" });
    expect(gateway.judge("claude.ai")).toMatchObject({ allowed: false, reason: "ai_provider" });
    expect(gateway.judge("metadata.google.internal")).toMatchObject({ allowed: false, reason: "metadata" });
    expect(gateway.judge("llm.company-gateway.example.org")).toMatchObject({ allowed: false, reason: "company_gateway" });
    expect(gateway.judge("ghcr.io")).toMatchObject({ allowed: false, reason: "registry" });
    expect(gateway.judge("other.s3.us-west-2.amazonaws.com")).toMatchObject({ allowed: false, reason: "s3" });
    expect(gateway.judge("tools.example.org").allowed).toBe(true);
    for (const host of ["api.anthropic.com", "claude.ai", "metadata.google.internal", "llm.company-gateway.example.org", "ghcr.io", "other.s3.us-west-2.amazonaws.com", "tools.example.org", "registry.npmjs.org"]) {
      const policy: EgressPolicy = { phase: "restricted", hosts: ["tools.example.org"], blocked: ["llm.company-gateway.example.org"] };
      expect({ allowed: gateway.judge(host).allowed, reason: gateway.judge(host).reason }, host).toEqual({ allowed: egressJudge(policy, host, { restrictedBlocksAi: true }).allowed, reason: egressJudge(policy, host, { restrictedBlocksAi: true }).reason });
    }
    // The worker (the host's own model calls) is not a sandbox.
    expect(gateway.hostAllowed("api.anthropic.com", "worker")).toBe(true);
  });

  it("port 80 answers a refusal with the words of its reason", async () => {
    hostResolver({});
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, RESTRICTED);
    const { plain } = await startHost(baseConfig(file, { restrictedBlocksAi: true }));
    const ask80 = (host: string): Promise<string> => new Promise((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: plain }, () => socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      let text = "";
      socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
      socket.on("error", () => undefined);
      socket.on("close", () => { resolve(text); });
      setTimeout(() => socket.destroy(), 2000).unref();
    });
    expect(await ask80("api.openai.com")).toContain("Blocked by Rovara: AI provider addresses cannot be reached from this machine.");
    expect(await ask80("ghcr.io")).toContain("Blocked by Rovara: image registries cannot be reached from this machine.");
    expect(await ask80("169.254.169.254")).toContain("Blocked by Rovara: this is not a web address Rovara can reach.");
  });

  it("a connection to another common port is answered with the fixed words and closed, and only from the sandbox network", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const free = await new Promise<number>((resolve) => { const probe = createNetServer().listen(0, "127.0.0.1", () => { const port = (probe.address() as AddressInfo).port; probe.close(() => { resolve(port); }); }); });
    const gateway = await load(baseConfig(file), { ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }), ROVARA_GW_REFUSED_PORTS: JSON.stringify([free]) });
    const started = gateway.main() as Array<Started & { refused: Server[] }>;
    cleanup.push(async () => { const one = started[0]!; one.dns.udp.close(); one.dns.tcp.close(); one.tls.close(); one.plain.close(); for (const server of one.refused) server.close(); });
    expect(started[0]!.refused.length).toBe(1);
    const text = await new Promise<string>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: free });
      let got = "";
      socket.on("data", (chunk) => { got += chunk.toString("latin1"); });
      socket.on("error", () => undefined);
      socket.on("close", () => { resolve(got); });
      setTimeout(() => socket.destroy(), 2000).unref();
    });
    expect(text).toBe("Blocked by Rovara: this machine can only reach web addresses on ports 80 and 443; any other port is not allowed.\r\n");
  });

  it("a client that speaks HTTP on another port gets a real 403 status line (not bare words, which read as an HTTP/0.9 success), and a client that sends something else gets the words", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const free = await new Promise<number>((resolve) => { const probe = createNetServer().listen(0, "127.0.0.1", () => { const port = (probe.address() as AddressInfo).port; probe.close(() => { resolve(port); }); }); });
    const gateway = await load(baseConfig(file), { ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }), ROVARA_GW_REFUSED_PORTS: JSON.stringify([free]) });
    const started = gateway.main() as Array<Started & { refused: Server[] }>;
    cleanup.push(async () => { const one = started[0]!; one.dns.udp.close(); one.dns.tcp.close(); one.tls.close(); one.plain.close(); for (const server of one.refused) server.close(); });
    const send = (bytes: string | Buffer): Promise<string> => new Promise((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: free });
      let got = "";
      socket.on("data", (chunk) => { got += chunk.toString("latin1"); });
      socket.on("error", () => undefined);
      socket.on("close", () => { resolve(got); });
      socket.write(bytes);
      setTimeout(() => socket.destroy(), 2000).unref();
    });
    const httpAnswer = await send("GET / HTTP/1.1\r\nHost: db.internal:" + String(free) + "\r\n\r\n");
    expect(httpAnswer.startsWith("HTTP/1.1 403 Forbidden\r\n")).toBe(true);
    expect(httpAnswer).toContain("connection: close");
    expect(httpAnswer).toContain("Blocked by Rovara: this machine can only reach web addresses on ports 80 and 443");
    // A real HTTP client reads it as a refusal: the status is 403, never a 200 with the words as the body.
    const status = await new Promise<number | undefined>((resolve) => {
      const request = http.get({ host: "127.0.0.1", port: free, path: "/" }, (response) => { response.resume();resolve(response.statusCode); });
      request.on("error", () => { resolve(undefined); });
      setTimeout(() => request.destroy(), 2000).unref();
    });
    expect(status).toBe(403);
    // Not HTTP (a TLS hello, a database greeting): the words and a close, as before.
    expect(await send(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00]))).toBe("Blocked by Rovara: this machine can only reach web addresses on ports 80 and 443; any other port is not allowed.\r\n");
  });

  it("EGRESS-403 review: the refused-port answer never forwards, leaks no request detail, and non-HTTP clients (silent, SSH banner, TLS hello, early close) still get only the words", async () => {
    // Static: the refused-port handler opens no outbound connection and pipes nothing anywhere.
    const handler = EGRESS_GATEWAY_SOURCE.slice(EGRESS_GATEWAY_SOURCE.indexOf("function startRefusedPorts("), EGRESS_GATEWAY_SOURCE.indexOf("function startNetwork("));
    expect(handler.length).toBeGreaterThan(100);
    expect(handler).not.toMatch(/\bconnect\(|createConnection|\.pipe\(|tls\.|http\.request|dns\./);
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const free = await new Promise<number>((resolve) => { const probe = createNetServer().listen(0, "127.0.0.1", () => { const port = (probe.address() as AddressInfo).port; probe.close(() => { resolve(port); }); }); });
    const gateway = await load(baseConfig(file, { limits: { refusedPeekMs: 50 } }), { ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }), ROVARA_GW_REFUSED_PORTS: JSON.stringify([free]) });
    const started = gateway.main() as Array<Started & { refused: Server[] }>;
    cleanup.push(async () => { const one = started[0]!; one.dns.udp.close(); one.dns.tcp.close(); one.tls.close(); one.plain.close(); for (const server of one.refused) server.close(); });
    const WORDS = "Blocked by Rovara: this machine can only reach web addresses on ports 80 and 443; any other port is not allowed.";
    const talk = (bytes: string | Buffer | undefined, endAtOnce = false): Promise<string> => new Promise((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: free });
      let got = "";
      socket.on("data", (chunk) => { got += chunk.toString("latin1"); });
      socket.on("error", () => undefined);
      socket.on("close", () => { resolve(got); });
      if (bytes !== undefined) socket.write(bytes);
      if (endAtOnce) socket.end();
      setTimeout(() => socket.destroy(), 2000).unref();
    });
    // Silent client: the words after the peek window.
    expect(await talk(undefined)).toBe(WORDS + "\r\n");
    // SSH client banner and a raw database-style line: words, never an HTTP status.
    expect(await talk("SSH-2.0-OpenSSH_9.6\r\n")).toBe(WORDS + "\r\n");
    expect(await talk("PING\r\n")).toBe(WORDS + "\r\n");
    // TLS ClientHello record header: words.
    expect(await talk(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03]))).toBe(WORDS + "\r\n");
    // A client that closes its side straight away (no bytes): the gateway survives and still answers the next client.
    await talk(undefined, true);
    // An HTTP request: the 403 body is exactly the words; nothing from the request (host, path, headers) is echoed back.
    const answer = await talk("POST /secret-path HTTP/1.1\r\nHost: db.internal.example:5432\r\nAuthorization: Bearer abc123\r\n\r\n");
    const [head, body] = answer.split("\r\n\r\n");
    expect(head!.split("\r\n")[0]).toBe("HTTP/1.1 403 Forbidden");
    expect(body).toBe(WORDS + "\n");
    for (const leak of ["db.internal", "secret-path", "abc123", "127.0.0.1", String(free)]) expect(answer).not.toContain(leak);
    // Still alive after all of the above.
    expect(await talk("GET / HTTP/1.0\r\n\r\n")).toContain("HTTP/1.1 403 Forbidden\r\n");
  });

  it("INFRA-BETA-1130: the other-port listeners are bounded: a client that keeps its side open is closed after the idle limit, and past the cap a new connection is closed at once with no words", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const free = await new Promise<number>((resolve) => { const probe = createNetServer().listen(0, "127.0.0.1", () => { const port = (probe.address() as AddressInfo).port; probe.close(() => { resolve(port); }); }); });
    const gateway = await load(baseConfig(file, { limits: { refusedMax: 2, refusedIdleMs: 300, refusedPeekMs: 10 } }), { ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }), ROVARA_GW_REFUSED_PORTS: JSON.stringify([free]) });
    const started = gateway.main() as Array<Started & { refused: Server[] }>;
    cleanup.push(async () => { const one = started[0]!; one.dns.udp.close(); one.dns.tcp.close(); one.tls.close(); one.plain.close(); for (const server of one.refused) server.close(); });
    // allowHalfOpen: the client never closes its own side. Its sockets are kept open on the client for the whole test, so only the gateway's own idle limit can free the cap.
    const clients: Array<ReturnType<typeof netConnect>> = [];
    cleanup.push(() => { for (const socket of clients) socket.destroy(); });
    const words = (): Promise<string> => new Promise((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: free, allowHalfOpen: true });
      clients.push(socket);
      let got = "";
      socket.on("data", (chunk) => { got += chunk.toString("latin1"); });
      socket.on("error", () => undefined);
      socket.on("end", () => { resolve(got); });
      socket.on("close", () => { resolve(got); });
    });
    expect(await words()).toContain("Blocked by Rovara");
    expect(await words()).toContain("Blocked by Rovara");
    // Two are held open by their clients: the cap (2) closes a third at once, with no words.
    expect(await words()).toBe("");
    // After the idle limit the gateway has closed its side of the two held ones, so the cap is free again although the clients never closed.
    await settle(700);
    expect(await words()).toContain("Blocked by Rovara");
  });

  it("review 1: the close is an absolute deadline from accept: a client that keeps sending bytes is still closed, and the cap frees", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const free = await new Promise<number>((resolve) => { const probe = createNetServer().listen(0, "127.0.0.1", () => { const port = (probe.address() as AddressInfo).port; probe.close(() => { resolve(port); }); }); });
    const gateway = await load(baseConfig(file, { limits: { refusedMax: 1, refusedIdleMs: 300 } }), { ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }), ROVARA_GW_REFUSED_PORTS: JSON.stringify([free]) });
    const started = gateway.main() as Array<Started & { refused: Server[] }>;
    cleanup.push(async () => { const one = started[0]!; one.dns.udp.close(); one.dns.tcp.close(); one.tls.close(); one.plain.close(); for (const server of one.refused) server.close(); });
    const opened = Date.now();
    const closedAfter = await new Promise<number>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: free, allowHalfOpen: true });
      const trickle = setInterval(() => { if (!socket.destroyed) socket.write("x"); }, 100);
      socket.on("error", () => undefined);
      socket.on("close", () => { clearInterval(trickle); resolve(Date.now() - opened); });
      setTimeout(() => { clearInterval(trickle); socket.destroy(); }, 3000).unref();
    });
    expect(closedAfter).toBeLessThan(1500);
    const next = await new Promise<string>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: free });
      let got = "";
      socket.on("data", (chunk) => { got += chunk.toString("latin1"); });
      socket.on("error", () => undefined);
      socket.on("close", () => { resolve(got); });
    });
    expect(next).toContain("Blocked by Rovara");
  });
});

describe("a kept lookup is judged again under the policy in force now (round 3, S2)", () => {
  it("a project host that is an alias for an AI provider is allowed while that is not blocked (restricted, setting off), and is refused at once when the open phase starts, though its answer is still kept", async () => {
    hostResolver({});
    const calls = await openResolver({ "tools.example.org": { cname: "api.openai.com" }, "api.openai.com": { a: ["104.18.1.1"] } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, RESTRICTED);
    const { udp } = await startHost(baseConfig(file));
    expect(await rcodeOf(udp, "tools.example.org")).toBe(0);
    const asked = calls.length;
    writePolicy(file, { phase: "open", hosts: [], blocked: [] });
    // The answer is still inside its five seconds: no new lookup is made, and it is refused all the same.
    expect(await rcodeOf(udp, "tools.example.org")).toBe(3);
    expect(calls.length).toBe(asked);
    // Back to restricted: the same kept answer is good again (nothing in this phase refuses it).
    writePolicy(file, RESTRICTED);
    expect(await rcodeOf(udp, "tools.example.org")).toBe(0);
  });

  it("an alias for the company's own gateway host is refused in every phase, fresh or kept", async () => {
    hostResolver({});
    await openResolver({ "innocent.example.com": { cname: "llm.company-gateway.example.org" }, "llm.company-gateway.example.org": { a: ["198.51.101.9"] } });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, { phase: "restricted", hosts: [], blocked: ["llm.company-gateway.example.org"] });
    const gateway = await load(baseConfig(file));
    // AI-STORES V3-4 round 4: refused in the restricted phase too (an alias for the project's own AI address).
    await expect(gateway.resolvePublic("innocent.example.com", "gate")).rejects.toThrow("blocked_name");
    writePolicy(file, { phase: "open", hosts: [], blocked: ["llm.company-gateway.example.org"] });
    await expect(gateway.resolvePublic("innocent.example.com", "gate")).rejects.toThrow("blocked_name");
    const fresh = await load(baseConfig(file));
    await expect(fresh.resolvePublic("innocent.example.com", "gate")).rejects.toThrow("blocked_name");
  });
});

describe("the open phase's destinations are logged, and a flood of one kind of line cannot hide another (round 3, S1)", () => {
  function helloFor(servername: string): Promise<Buffer> {
    return new Promise((resolve) => {
      const server = createNetServer((socket) => { socket.once("data", (data) => { resolve(data); socket.destroy(); server.close(); }); }).listen(0, "127.0.0.1", () => {
        const client = tlsConnect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, rejectUnauthorized: false, servername });
        client.on("error", () => undefined);
      });
    });
  }
  function fakeUpstream(): void {
    const original = net.connect;
    (net as { connect: unknown }).connect = (options: { host: string; port: number }, ...rest: unknown[]) => {
      if (options.host === "127.0.0.1") return (original as (...args: unknown[]) => net.Socket)(options, ...rest);
      class Fake extends Duplex { setTimeout(): this { return this; } override _read(): void { /* nothing to read */ } override _write(_chunk: unknown, _encoding: unknown, done: () => void): void { done(); } }
      const fake = new Fake();
      setImmediate(() => fake.emit("connect"));
      return fake;
    };
    cleanup.push(() => { (net as { connect: unknown }).connect = original; });
  }
  const connectTls = async (port: number, name: string): Promise<void> => {
    const hello = await helloFor(name);
    await new Promise<void>((resolve) => { const socket = netConnect({ host: "127.0.0.1", port }, () => socket.write(hello)); socket.on("error", () => undefined); setTimeout(() => { socket.destroy(); resolve(); }, 250); });
  };

  it("every allowed destination is one line (host, port, phase and why it was let through), once per ten minutes for the same one; a base name in a normal step is not logged; nothing else is on the line", async () => {
    hostResolver({ "registry.npmjs.org": ["104.16.1.1"] });
    await openResolver({ "download.example.com": { a: ["93.184.216.34"] }, "plain.example.com": { a: ["93.184.216.35"] }, "tools.example.org": { a: ["198.51.101.7"] } });
    fakeUpstream();
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const gateway = await load(baseConfig(file), { ROVARA_GW_TEST_LOG: "1", ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }) });
    const started = gateway.main();
    const one = started[0]!;
    cleanup.push(async () => { one.dns.udp.close(); one.dns.tcp.close(); one.tls.close(); one.plain.close(); (one.plain as Server & { closeAllConnections?: () => void }).closeAllConnections?.(); });
    const listening = (server: Server): Promise<number> => new Promise((resolve) => { const done = (): void => resolve((server.address() as AddressInfo).port); if (server.listening) done(); else server.once("listening", done); });
    const tls = await listening(one.tls);
    const plain = await listening(one.plain);
    await connectTls(tls, "download.example.com");
    await connectTls(tls, "download.example.com");
    await new Promise<void>((resolve) => { const socket = netConnect({ host: "127.0.0.1", port: plain }, () => socket.write("GET /secret/path?token=abc HTTP/1.1\r\nHost: plain.example.com\r\nConnection: close\r\n\r\n")); socket.on("error", () => undefined); socket.on("close", () => { resolve(); }); setTimeout(() => { socket.destroy(); resolve(); }, 500); });
    writePolicy(file, RESTRICTED);
    await connectTls(tls, "registry.npmjs.org");
    await connectTls(tls, "tools.example.org");
    const allowed = gateway.testLines.filter((line) => line["event"] === "allowed");
    expect(allowed).toEqual([
      { component: "egress-gateway", event: "allowed", host: "download.example.com", port: 443, phase: "open", kind: "open" },
      { component: "egress-gateway", event: "allowed", host: "plain.example.com", port: 80, phase: "open", kind: "open" },
      { component: "egress-gateway", event: "allowed", host: "tools.example.org", port: 443, phase: "restricted", kind: "project" },
    ]);
    expect(JSON.stringify(gateway.testLines)).not.toContain("secret");
    expect(JSON.stringify(gateway.testLines)).not.toContain("token");
  });

  it("each kind of line has its own budget: 250 refusals do not hide a metadata refusal, the lines dropped are counted in a log_dropped line, and a quiet minute still reports them", async () => {
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    const gateway = await load(baseConfig(file), { ROVARA_GW_TEST_LOG: "1" });
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    cleanup.push(() => { spy.mockRestore(); });
    for (let index = 0; index < 250; index += 1) gateway.logNow("refused", { port: 443, reason: "ai_provider", host: `h${String(index)}.example.com` }, "refused");
    gateway.logNow("refused", { port: 443, reason: "metadata", host: "metadata.google.internal" }, "metadata");
    gateway.logNow("allowed", { host: "download.example.com", port: 443, phase: "open", kind: "open" }, "allowed");
    expect(gateway.testLines.filter((line) => line["event"] === "refused").length).toBe(201);
    expect(gateway.testLines.filter((line) => line["reason"] === "metadata").length).toBe(1);
    expect(gateway.testLines.filter((line) => line["event"] === "allowed").length).toBe(1);
    expect(gateway.testLines.some((line) => line["event"] === "log_dropped")).toBe(false);
    // The minute ends with nothing more said: the periodic flush reports what was dropped.
    clock += 61_000;
    gateway.flushDropped();
    expect(gateway.testLines.filter((line) => line["event"] === "log_dropped")).toEqual([{ component: "egress-gateway", event: "log_dropped", budget: "refused", dropped: 50 }]);
    // And a busy gateway reports it with the next line of that kind.
    for (let index = 0; index < 205; index += 1) gateway.logNow("refused", { port: 443, reason: "ai_provider", host: "x.example.com" }, "refused");
    clock += 61_000;
    gateway.logNow("refused", { port: 443, reason: "ai_provider", host: "y.example.com" }, "refused");
    expect(gateway.testLines.filter((line) => line["event"] === "log_dropped").map((line) => line["dropped"])).toEqual([50, 5]);
  });
});

describe("round 4 (N4): a metadata hit is logged under the metadata budget whichever way it was reached, and a resolver that is not there is skipped for a minute", () => {
  function helloFor(servername: string): Promise<Buffer> {
    return new Promise((resolve) => {
      const server = createNetServer((socket) => { socket.once("data", (data) => { resolve(data); socket.destroy(); server.close(); }); }).listen(0, "127.0.0.1", () => {
        const client = tlsConnect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, rejectUnauthorized: false, servername });
        client.on("error", () => undefined);
      });
    });
  }
  it("a name that resolves to a metadata address, an alias for a metadata name and an alias for an AI host are refused with their own reasons; only the first two are the metadata budget's", async () => {
    hostResolver({});
    await openResolver({
      "via-address.example.com": { a: ["169.254.169.254"] },
      "via-alias.example.com": { cname: "metadata.google.internal" },
      "metadata.google.internal": { a: ["198.51.101.50"] },
      "via-ai.example.com": { cname: "api.openai.com" },
      "api.openai.com": { a: ["104.18.1.1"] },
      "to-private.example.com": { a: ["10.1.2.3"] },
    });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const gateway = await load(baseConfig(file), { ROVARA_GW_TEST_LOG: "1", ROVARA_GW_TEST_ADDRESSES: JSON.stringify({ worker: [], sandbox: ["127.0.0.1"], external: ["10.9.9.2"] }) });
    const started = gateway.main();
    const one = started[0]!;
    cleanup.push(async () => { one.dns.udp.close(); one.dns.tcp.close(); one.tls.close(); one.plain.close(); });
    const tls = await new Promise<number>((resolve) => { const done = (): void => resolve((one.tls.address() as AddressInfo).port); if (one.tls.listening) done(); else one.tls.once("listening", done); });
    for (const name of ["via-address.example.com", "via-alias.example.com", "via-ai.example.com", "to-private.example.com"]) {
      const hello = await helloFor(name);
      await new Promise<void>((resolve) => { const socket = netConnect({ host: "127.0.0.1", port: tls }, () => socket.write(hello)); socket.on("error", () => undefined); socket.on("close", () => { resolve(); }); setTimeout(() => { socket.destroy(); resolve(); }, 1500); });
    }
    const reasons = Object.fromEntries(gateway.testLines.filter((line) => line["event"] === "refused").map((line) => [String(line["host"]), String(line["reason"])]));
    expect(reasons).toEqual({ "via-address.example.com": "metadata", "via-alias.example.com": "metadata", "via-ai.example.com": "blocked_name", "to-private.example.com": "private_address" });
  });

  it("a resolver that never answers costs one wait, then the lookup goes straight to the host's resolver for a minute", async () => {
    const free = await new Promise<number>((resolve) => { const probe = createSocket("udp4"); probe.bind(0, "127.0.0.1", () => { const port = probe.address().port; probe.close(() => { resolve(port); }); }); });
    hostResolver({ "a.example.com": ["93.184.216.34"], "b.example.com": ["93.184.216.35"] });
    const directory = await folder();
    const file = join(directory, "egress-policy.json");
    writePolicy(file, OPEN);
    const gateway = await load(baseConfig(file, { resolvers: [{ address: "127.0.0.1", port: free }] }));
    const started = Date.now();
    expect(await gateway.resolvePublic("a.example.com", "gate")).toEqual(["93.184.216.34"]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2500);
    const second = Date.now();
    expect(await gateway.resolvePublic("b.example.com", "gate")).toEqual(["93.184.216.35"]);
    expect(Date.now() - second).toBeLessThan(500);
  }, 15000);
});
