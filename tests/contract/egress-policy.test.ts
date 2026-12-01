// NETWORK-B slice 2: the per-invocation egress policy as pure data: the block list (cloud metadata and AI providers), the project's hosts as the broker computes them, what the worker and the gateway make of a file they cannot trust,
// and the typed reference of the gateway's name judgement.
import { describe, expect, it } from "vitest";
import {
  EGRESS_RESOLVER_ADDRESSES, EGRESS_RESOLVER_SUBNETS, EGRESS_RESOLVER_VPC_CIDR, EGRESS_OPEN_BLOCK, EGRESS_OPEN_MAX_MS, EGRESS_POLICY_HOSTS_MAX, METADATA_ADDRESS_BLOCK, RESTRICTED_NO_HOSTS, aiProviderBlock, effectiveEgress, effectiveHosts, egressJudge, isBlockedAddress, isOpenBlockedName,
  normalizeEgressPolicy, parsePolicyFile, policyFileOf, projectCovers, effectiveBlocked, EGRESS_REFUSALS, EGRESS_REFUSAL_WORDS, EGRESS_REFUSED_PORTS, RESTRICTED_BLOCKS_AI_PROVIDERS, type EgressPolicy,
} from "../../packages/contracts/src/egress-policy.js";
import { builtinModelCatalog } from "../../packages/contracts/src/model-catalog-rows.js";

const NOW = 1_800_000_000_000;
const OPEN: EgressPolicy = { phase: "open", hosts: [] };

describe("the open block list", () => {
  it("covers cloud metadata by name and every metadata address in any spelling", () => {
    for (const name of ["metadata.google.internal", "metadata.goog", "x.metadata.goog", "instance-data.ec2.internal", "metadata.tencentyun.com"]) expect(isOpenBlockedName(name), name).toBe(true);
    for (const address of ["169.254.169.254", "169.254.170.2", "169.254.170.23", "fd00:ec2::254", "FD00:EC2::254", "::ffff:169.254.169.254", "100.100.100.200", "192.0.0.192"]) expect(isBlockedAddress(address), address).toBe(true);
    for (const address of ["10.0.0.1", "127.0.0.1", "172.16.0.1", "192.168.1.1", "0.0.0.0", "224.0.0.1", "::1", "2001:db8::1", "not an address", "1.2.3", "256.1.1.1"]) expect(isBlockedAddress(address), address).toBe(true);
    for (const address of ["8.8.8.8", "140.82.112.3", "151.101.1.1"]) expect(isBlockedAddress(address), address).toBe(false);
  });

  it("covers every host of every row of the model catalog, and the suffixes, so a catalog row cannot exist without a block entry", () => {
    for (const row of builtinModelCatalog().rows) {
      for (const host of row.hosts) expect(isOpenBlockedName(host), host).toBe(true);
      for (const suffix of row.hostSuffixes) expect(isOpenBlockedName(`resource.${suffix}`), suffix).toBe(true);
    }
    expect(aiProviderBlock()).toEqual([...new Set(aiProviderBlock())].sort());
  });

  it("covers the AI providers every installation knows, and Bedrock in every region, and leaves ordinary and shared hosts alone", () => {
    for (const name of ["api.openai.com", "api.anthropic.com", "generativelanguage.googleapis.com", "us-central1-aiplatform.googleapis.com", "openrouter.ai", "api.mistral.ai", "bedrock-runtime.us-east-1.amazonaws.com", "bedrock-runtime.eu-west-3.amazonaws.com", "bedrock-agent-runtime.us-west-2.amazonaws.com", "myres.openai.azure.com", "chatgpt.com"]) expect(isOpenBlockedName(name), name).toBe(true);
    for (const name of ["registry.npmjs.org", "github.com", "storage.googleapis.com", "oauth2.googleapis.com", "sts.googleapis.com", "example.com", "s3.us-east-1.amazonaws.com", "docs.openai.com"]) expect(isOpenBlockedName(name), name).toBe(false);
    expect(EGRESS_OPEN_BLOCK.length).toBeGreaterThan(40);
  });

  it("the consumer and developer web apps of the AI vendors are blocked too, and so are the bare suffixes of the catalog (round 2, F4)", () => {
    for (const name of ["claude.ai", "platform.claude.com", "console.anthropic.com", "openai.com", "codex.openai.com", "platform.openai.com", "grok.com", "inference.api.cohere.com", "cloud.cerebras.ai", "gemini.google.com", "aistudio.google.com",
      "ml.googleapis.com", "api.cursor.sh", "api2.cursor.sh", "api.openrouter.ai", "chat.mistral.ai", "chat.deepseek.com", "www.perplexity.ai", "openai.azure.com", "cognitiveservices.azure.com"]) expect(isOpenBlockedName(name), name).toBe(true);
    // Not AI: model weights and datasets, the google token hosts, ordinary sites.
    for (const name of ["huggingface.co", "cdn-lfs.huggingface.co", "oauth2.googleapis.com", "storage.googleapis.com", "github.com", "docs.python.org", "docs.deepseek.com", "docs.openai.com", "status.anthropic.com"]) expect(isOpenBlockedName(name), name).toBe(false);
  });

  it("the company's own gateway hosts are exact plain names, at most twenty, in the policy and its file", () => {
    expect(effectiveBlocked(["LLM.example.org", "llm.example.org", "*.example.org", "1.2.3.4", "x", 5, "b.example.org"])).toEqual(["b.example.org", "llm.example.org"]);
    expect(effectiveBlocked(Array.from({ length: 60 }, (_, index) => `g${String(index)}.example.org`)).length).toBe(20);
    expect(effectiveEgress({ phase: "open", projectHosts: [], blockedHosts: ["llm.example.org"] })).toEqual({ phase: "open", hosts: [], blocked: ["llm.example.org"] });
    expect(effectiveEgress({ phase: "restricted", projectHosts: [], blockedHosts: [] })).toEqual({ phase: "restricted", hosts: [] });
    expect(normalizeEgressPolicy({ phase: "open", hosts: [], blocked: ["llm.example.org", "bad host"] })).toEqual({ phase: "open", hosts: [], blocked: ["llm.example.org"] });
    expect(parsePolicyFile(JSON.stringify(policyFileOf({ phase: "open", hosts: [], blocked: ["llm.example.org"] }, NOW)), NOW + 1000)).toEqual({ phase: "open", hosts: [], blocked: ["llm.example.org"] });
    expect(egressJudge({ phase: "open", hosts: [], blocked: ["llm.example.org"] }, "llm.example.org").allowed).toBe(false);
    expect(egressJudge({ phase: "open", hosts: [], blocked: ["llm.example.org"] }, "other.example.org").allowed).toBe(true);
  });

  it("the open-phase resolver is two fixed private addresses, one per zone, inside a /24 that is not the install's own range", () => {
    expect(EGRESS_RESOLVER_VPC_CIDR).toBe("10.43.0.0/24");
    expect(EGRESS_RESOLVER_SUBNETS).toEqual([{ cidr: "10.43.0.0/26", address: "10.43.0.10" }, { cidr: "10.43.0.64/26", address: "10.43.0.74" }]);
    expect(EGRESS_RESOLVER_ADDRESSES).toEqual(["10.43.0.10", "10.43.0.74"]);
    // The gateway never dials them (they are not public): they are DNS servers only.
    for (const address of EGRESS_RESOLVER_ADDRESSES) expect(isBlockedAddress(address)).toBe(true);
    expect(METADATA_ADDRESS_BLOCK).toContain("169.254.169.254");
  });
});

describe("the project's hosts as the broker puts them in a policy", () => {
  it("keeps exact hosts and `*.base` entries, lower-cased, sorted, without duplicates", () => {
    expect(effectiveHosts(["B.Example.com", "a.example.org", "*.cdn.example.net", "a.example.org"])).toEqual(["*.cdn.example.net", "a.example.org", "b.example.com"]);
    expect(effectiveHosts(undefined)).toEqual([]);
  });

  it("drops what is not a host, a public suffix, a wildcard over one, an address, a model host, a metadata name", () => {
    const dropped = ["*", "*.*", "*.com", "com", "co.uk", "*.co.uk", "a*.example.com", "x.*.example.com", "10.0.0.1", "169.254.169.254", "localhost", "https://example.com", "example.com:443", "api.openai.com", "*.openai.azure.com", "openrouter.ai", "metadata.google.internal", "*.metadata.goog", "bedrock-runtime.us-east-1.amazonaws.com", ""];
    expect(effectiveHosts(dropped)).toEqual([]);
  });

  it("keeps an S3 name only as an exact BUCKET host: a bare S3 service host and every wildcard over S3 are dropped", () => {
    expect(effectiveHosts(["assets.s3.us-east-2.amazonaws.com", "s3.us-east-2.amazonaws.com", "*.s3.us-east-2.amazonaws.com", "*.s3.amazonaws.com", "s3.amazonaws.com"])).toEqual(["assets.s3.us-east-2.amazonaws.com"]);
  });

  it("holds at most EGRESS_POLICY_HOSTS_MAX", () => {
    expect(effectiveHosts(Array.from({ length: 300 }, (_, index) => `host${String(index)}.example.com`)).length).toBe(EGRESS_POLICY_HOSTS_MAX);
  });

  it("effectiveEgress is the phase and those hosts", () => {
    expect(effectiveEgress({ phase: "restricted", projectHosts: ["a.example.org", "api.openai.com"] })).toEqual({ phase: "restricted", hosts: ["a.example.org"] });
    expect(effectiveEgress({ phase: "open", projectHosts: undefined })).toEqual({ phase: "open", hosts: [] });
  });
});

describe("what a worker and a gateway make of a policy they cannot trust", () => {
  it("normalizes anything unreadable to closed with no project hosts", () => {
    for (const value of [undefined, null, 7, "open", [], {}, { phase: "open" }, { phase: "wide open", hosts: [] }, { phase: "open", hosts: "a.example.org" }]) expect(normalizeEgressPolicy(value), String(JSON.stringify(value))).toEqual(RESTRICTED_NO_HOSTS);
    expect(normalizeEgressPolicy({ phase: "restricted", hosts: ["a.example.org", "api.openai.com", 5] })).toEqual({ phase: "restricted", hosts: ["a.example.org"] });
  });

  it("an open policy file carries its own end; anything else about the file reads as closed", () => {
    expect(policyFileOf(OPEN, NOW)).toEqual({ version: 1, phase: "open", hosts: [], notAfter: NOW + EGRESS_OPEN_MAX_MS });
    expect(policyFileOf({ phase: "restricted", hosts: ["a.example.org"] }, NOW)).toEqual({ version: 1, phase: "restricted", hosts: ["a.example.org"] });
    const text = (value: unknown): string => JSON.stringify(value);
    expect(parsePolicyFile(text(policyFileOf(OPEN, NOW)), NOW + 1000)).toEqual(OPEN);
    expect(parsePolicyFile(text(policyFileOf(OPEN, NOW)), NOW + EGRESS_OPEN_MAX_MS + 1)).toEqual(RESTRICTED_NO_HOSTS);
    for (const bad of ["", "{nope", "[]", "null", text({ phase: "open", hosts: [], notAfter: NOW + 1000 }), text({ version: 2, phase: "open", hosts: [], notAfter: NOW + 1000 }), text({ version: 1, phase: "open", hosts: [] }),
      text({ version: 1, phase: "open", hosts: [], notAfter: NOW + 10 * EGRESS_OPEN_MAX_MS }), text({ version: 1, phase: "open", hosts: [], notAfter: "soon" }), "x".repeat(20_000)]) expect(parsePolicyFile(bad, NOW), bad.slice(0, 30)).toEqual(RESTRICTED_NO_HOSTS);
    // An open policy past its end keeps the project's hosts: it falls back to restricted, not to nothing.
    expect(parsePolicyFile(text({ version: 1, phase: "open", hosts: ["a.example.org"], notAfter: NOW - 1 }), NOW)).toEqual({ phase: "restricted", hosts: ["a.example.org"] });
  });
});

describe("the typed reference of the gateway's judgement (a sandbox's name, before any lookup)", () => {
  const restricted: EgressPolicy = { phase: "restricted", hosts: ["tools.example.org", "*.corp-cdn.example.net", "assets.s3.us-east-2.amazonaws.com"] };

  it("open: every plain public name except the block list; looked up by the gateway itself", () => {
    expect(egressJudge(OPEN, "anything.example.com")).toEqual({ allowed: true, route: "gate", kind: "open" });
    expect(egressJudge(OPEN, "ghcr.io")).toMatchObject({ allowed: true });
    expect(egressJudge(OPEN, "bucket.s3.us-east-2.amazonaws.com")).toMatchObject({ allowed: true });
    for (const host of ["api.openai.com", "metadata.google.internal", "bedrock-runtime.us-east-1.amazonaws.com", "127.0.0.1", "169.254.169.254", "localhost", "a_b.example.com"]) expect(egressJudge(OPEN, host).allowed, host).toBe(false);
  });

  it("AI-STORES V3-4 round 4: a host the project lists AND the company's gateway hosts name is refused in the restricted phase, with the AI setting off or on", () => {
    const both: EgressPolicy = { phase: "restricted", hosts: ["llm.example.org", "*.example.net"], blocked: ["llm.example.org"] };
    for (const on of [false, true]) {
      expect(egressJudge(both, "llm.example.org", { restrictedBlocksAi: on })).toEqual({ allowed: false, reason: "company_gateway" });
      expect(egressJudge(both, "api.example.net", { restrictedBlocksAi: on })).toMatchObject({ allowed: true, kind: "project" });
      expect(egressJudge(both, "other.example.com", { restrictedBlocksAi: on })).toMatchObject({ allowed: true, kind: "base" });
    }
  });
  it("cloud metadata is refused in every phase; the AI providers in the open phase always and in the restricted phase only when the one setting is on (off today); the company's own gateway hosts (a project's own AI address) in EVERY phase (AI-STORES V3-4 round 4)", () => {
    const withGateway: EgressPolicy = { phase: "restricted", hosts: [], blocked: ["llm.example.org"] };
    expect(RESTRICTED_BLOCKS_AI_PROVIDERS).toBe(false); // flipped by the Product AI stage 3 lane, which updates this line
    // The setting's default is what egressJudge uses; both states are run explicitly.
    expect(egressJudge(withGateway, "api.anthropic.com")).toEqual(egressJudge(withGateway, "api.anthropic.com", { restrictedBlocksAi: RESTRICTED_BLOCKS_AI_PROVIDERS }));
    expect(egressJudge(withGateway, "api.anthropic.com", { restrictedBlocksAi: false })).toMatchObject({ allowed: true, kind: "base" });
    expect(egressJudge(withGateway, "llm.example.org", { restrictedBlocksAi: false })).toEqual({ allowed: false, reason: "company_gateway" });
    expect(egressJudge(withGateway, "api.anthropic.com", { restrictedBlocksAi: true })).toEqual({ allowed: false, reason: "ai_provider" });
    expect(egressJudge(withGateway, "llm.example.org", { restrictedBlocksAi: true })).toEqual({ allowed: false, reason: "company_gateway" });
    for (const on of [false, true]) {
      expect(egressJudge(withGateway, "metadata.google.internal", { restrictedBlocksAi: on })).toEqual({ allowed: false, reason: "metadata" });
      expect(egressJudge(withGateway, "ghcr.io", { restrictedBlocksAi: on })).toEqual({ allowed: false, reason: "registry" });
      expect(egressJudge(withGateway, "1.2.3.4", { restrictedBlocksAi: on })).toEqual({ allowed: false, reason: "not_a_name" });
    }
    // The open phase: from day one, whatever the setting says.
    const open: EgressPolicy = { phase: "open", hosts: [], blocked: ["llm.example.org"] };
    for (const on of [false, true]) {
      expect(egressJudge(open, "api.anthropic.com", { restrictedBlocksAi: on })).toEqual({ allowed: false, reason: "ai_provider" });
      expect(egressJudge(open, "llm.example.org", { restrictedBlocksAi: on })).toEqual({ allowed: false, reason: "company_gateway" });
    }
    expect(egressJudge(OPEN, "ghcr.io").allowed).toBe(true);
    for (const reason of EGRESS_REFUSALS) expect(EGRESS_REFUSAL_WORDS[reason]).toMatch(/^Blocked by Rovara: /u);
    expect(EGRESS_REFUSED_PORTS).toEqual(expect.arrayContaining([22, 3306, 5432, 6379]));
    expect(EGRESS_REFUSED_PORTS.every((port) => port >= 21 && port !== 80 && port !== 443)).toBe(true);
  });

  it("restricted: the base list is left to the host's resolver, the project's hosts go to the gateway's own, the registries and S3 stay denied", () => {
    expect(egressJudge(restricted, "registry.npmjs.org")).toEqual({ allowed: true, route: "host", kind: "base" });
    expect(egressJudge(restricted, "tools.example.org")).toEqual({ allowed: true, route: "gate", kind: "project" });
    expect(egressJudge(restricted, "a.corp-cdn.example.net")).toEqual({ allowed: true, route: "gate", kind: "project" });
    expect(egressJudge(restricted, "a.b.corp-cdn.example.net")).toMatchObject({ kind: "project" });
    // A wildcard is subdomains only, never the bare domain (which is then just a name for the host's resolver).
    expect(egressJudge(restricted, "corp-cdn.example.net")).toEqual({ allowed: true, route: "host", kind: "base" });
    expect(egressJudge(restricted, "assets.s3.us-east-2.amazonaws.com")).toMatchObject({ allowed: true, kind: "project" });
    for (const host of ["other.s3.us-east-2.amazonaws.com", "s3.us-east-2.amazonaws.com", "ghcr.io", "registry-1.docker.io", "api.ecr.us-east-1.amazonaws.com", "123456789012.dkr.ecr.us-west-2.amazonaws.com", "10.0.0.1"]) expect(egressJudge(restricted, host).allowed, host).toBe(false);
    // The registries are never lifted by a project list.
    expect(egressJudge({ phase: "restricted", hosts: ["ghcr.io"] }, "ghcr.io").allowed).toBe(false);
  });

  it("projectCovers is subdomains only for a wildcard and exact otherwise", () => {
    expect(projectCovers(["*.example.org"], "a.example.org")).toBe(true);
    expect(projectCovers(["*.example.org"], "example.org")).toBe(false);
    expect(projectCovers(["*.example.org"], "notexample.org")).toBe(false);
    expect(projectCovers(["example.org"], "a.example.org")).toBe(false);
  });
});
