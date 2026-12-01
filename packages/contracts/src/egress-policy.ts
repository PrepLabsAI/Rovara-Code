// NETWORK-B slice 2 (owner decision 2026-11-30): what one machine's egress gate lets a sandbox reach, per invocation.
//
//   open        Get ready only (the setup session's own invocations). Everything on the public internet EXCEPT the open block list: cloud metadata (names and addresses) and AI provider hosts, so a setup script cannot spend money
//               outside Rovara's controls. The registry and S3 denies do not apply here (exfil to any host is already possible in this phase).
//   restricted  every other invocation. The base list (what the install's DNS firewall answers, unchanged) plus the project's own allowed addresses (exact hosts, and `*.base` for subdomains only).
//
// The BROKER decides the phase from the invocation kind (never from the repository, the worker or the sandbox) and sends `egressPolicy` on every invocation that runs code. The WORKER (the only writer) puts it in one small file before
// any agent command runs and takes it back when the invocation ends. The GATEWAY (egress-gateway-source.ts) reads that file on every decision and reads anything it cannot trust as `restricted` with no project hosts.
// The gateway program is plain JS inside a string; `egressJudge` below is the typed reference it mirrors, and a test runs both over one corpus.
//
// Pure: no I/O, no clock except the `now` a caller passes.
import { z } from "zod";
import { isAllowedDomain } from "./app-projects.js";
import { builtinModelCatalog } from "./model-catalog-rows.js";
import { modelHostBlockList, modelHostSuffixBlockList } from "./model-egress-block.js";
import { SANDBOX_REGISTRY_DENY, SANDBOX_S3_DENY, isProjectAllowableS3Host, isSandboxS3Name, sandboxDenyPatternCovers } from "./sandbox-deny-domains.js";

/** The invocation field this travels in, sent only to a worker that lists this feature. */
export const EGRESS_POLICY_FEATURE = "invocation.egressPolicy.v1" as const;

export const EGRESS_PHASES = ["open", "restricted"] as const;
export type EgressPhase = (typeof EGRESS_PHASES)[number];

/** At most this many project hosts in one policy (the project's list holds 100). */
export const EGRESS_POLICY_HOSTS_MAX = 100;
/**
 * An `open` policy is a LEASE (round 2, F2): the worker rewrites it every EGRESS_OPEN_HEARTBEAT_MS while an open invocation runs, and the gateway reads it as open only until its `notAfter`, which is at most EGRESS_OPEN_MAX_MS ahead.
 * A worker that died, a reboot, a hung process: the machine is restricted within the lease, with nobody having to notice.
 */
export const EGRESS_OPEN_MAX_MS = 90_000;
export const EGRESS_OPEN_HEARTBEAT_MS = 30_000;
/** At most this many extra blocked hosts (a company's own model gateway hosts) in one policy. */
export const EGRESS_POLICY_BLOCKED_MAX = 20;
export const EGRESS_POLICY_FILE_MAX_BYTES = 16_384;

/** The field of an invocation. The worker takes any short strings and filters (so a broker with a newer rule never makes an older worker refuse an invocation). */
export const EgressPolicySchema = z.object({
  phase: z.enum(EGRESS_PHASES),
  hosts: z.array(z.string().max(253)).max(EGRESS_POLICY_HOSTS_MAX),
  /** Exact hosts the open phase may not reach besides the fixed block list: the company's own model gateway hosts. Absent = none. */
  blocked: z.array(z.string().max(253)).max(EGRESS_POLICY_BLOCKED_MAX).optional(),
}).strict();
export type EgressPolicy = z.infer<typeof EgressPolicySchema>;

/** The policy of anything that is not said: closed, no project hosts. */
export const RESTRICTED_NO_HOSTS: EgressPolicy = { phase: "restricted", hosts: [] };

/** The file the worker writes and the gateway reads (`/var/lib/rovara-egress/egress-policy.json`): the policy and, for `open`, the moment its lease ends (after which it reads as restricted). */
export interface EgressPolicyFile extends EgressPolicy { version: 1; notAfter?: number }

// ---- the open block list

/** Cloud metadata services by name: the instance's own credentials and identity live behind them. Exact names or `*.suffix` (subdomains only), the gateway's pattern syntax. */
export const METADATA_NAME_BLOCK: readonly string[] = [
  "metadata.google.internal", "metadata.goog", "*.metadata.goog", "instance-data.ec2.internal", "metadata.tencentyun.com", "metadata.platformequinix.com", "metadata.packet.net", "metadata.azure.com",
];

/** Cloud metadata services by address, in every spelling the clouds document (AWS IMDS and its IPv6 form, the ECS task endpoint, EKS pod identity, Alibaba, Oracle). A name that RESOLVES to one is refused too. */
export const METADATA_ADDRESS_BLOCK: readonly string[] = ["169.254.169.254", "169.254.170.2", "169.254.170.23", "fd00:ec2::254", "fd00:ec2::23", "100.100.100.200", "192.0.0.192"];

/**
 * AI model API hosts the model catalog does not list yet (the catalog has the biggest vendors). ONE list, exact host names, lower case. A host on it is refused as an exact address (host-rules.ts), and so is a wildcard over any ancestor of
 * it (`*.deepseek.com`); it is also on the open block list of a Get ready sandbox. To extend: add the vendor's API host here (one name per entry, in the group it belongs to) and add it to the `model_host` probes in
 * tests/unit/project-addresses-rules.test.ts. A vendor that is added to the model catalog needs no entry here: the catalog is read first.
 */
export const EXTRA_MODEL_API_HOSTS: readonly string[] = [
  // frontier and open-weight model makers
  "api.deepseek.com", "api.x.ai", "api.moonshot.ai", "api.moonshot.cn", "api.minimax.io", "api.minimaxi.com", "api.z.ai", "open.bigmodel.cn", "dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com",
  "ark.cn-beijing.volces.com", "api.ai21.com", "api.reka.ai", "api.upstage.ai", "api.inceptionlabs.ai", "api.llama.com", "api.llama-api.com",
  // hosted inference and routers
  "api.perplexity.ai", "api.fireworks.ai", "api.cerebras.ai", "api.sambanova.ai", "api.deepinfra.com", "api.hyperbolic.xyz", "api.novita.ai", "api.studio.nebius.ai", "api.nebius.com", "api.siliconflow.cn", "api.siliconflow.com",
  "integrate.api.nvidia.com", "api.replicate.com", "api-inference.huggingface.co", "router.huggingface.co", "api.friendli.ai", "api.venice.ai", "api.anyscale.com", "inference.baseten.co", "api.lambda.ai", "api.openpipe.ai",
  // embeddings, image and developer-assistant model APIs
  "api.voyageai.com", "api.jina.ai", "api.stability.ai", "api.githubcopilot.com", "models.github.ai", "api.individual.githubcopilot.com",
];

/**
 * The cloud providers' own AI model endpoints and the AI providers the catalog may not have yet, as exact names, `*.suffix` (subdomains only) or the gateway's one-label `*` (a label ending in `*` is any label with that prefix).
 * Google's token hosts are shared by other APIs and are never here. This is part of the ONE list of AI hosts: host-rules.ts (what a person may allow) and the open block list (what a Get ready sandbox may not reach) both read `AI_PROVIDER_BLOCK`.
 */
export const AI_PROVIDER_PATTERNS: readonly string[] = [
  ...EXTRA_MODEL_API_HOSTS,
  "api.openai.com", "*.api.openai.com", "chatgpt.com", "auth.openai.com", "api.anthropic.com", "generativelanguage.googleapis.com", "aiplatform.googleapis.com", "*.aiplatform.googleapis.com",
  "openrouter.ai", "api.mistral.ai", "codestral.mistral.ai", "api.cohere.com", "api.cohere.ai", "api.groq.com", "api.together.xyz", "api.together.ai", "api.x.ai", "api.deepseek.com", "api.perplexity.ai", "api.fireworks.ai",
  // Amazon Bedrock (any bedrock* service name, in every region and partition spelling) and SageMaker runtime
  "bedrock.*.amazonaws.com", "bedrock*.*.amazonaws.com", "bedrock.*.amazonaws.com.cn", "bedrock*.*.amazonaws.com.cn", "bedrock.*.api.aws", "bedrock*.*.api.aws",
  "runtime.sagemaker.*.amazonaws.com", "runtime-fips.sagemaker.*.amazonaws.com", "runtime.sagemaker.*.amazonaws.com.cn", "runtime.sagemaker.*.api.aws", "runtime-fips.sagemaker.*.api.aws",
  "*.openai.azure.com", "*.cognitiveservices.azure.com", "*.services.ai.azure.com", "*.models.ai.azure.com", "models.inference.ai.azure.com",
  "gateway.ai.cloudflare.com", "ai-gateway.vercel.sh", "api.portkey.ai",
  // The consumer and developer web apps of the AI vendors (a script or an agent can spend a person's plan or a key through them). EXACT names only: a vendor's other hosts (its docs, its status page) are not model hosts, and host-rules.ts reads this same list.
  "claude.ai", "www.claude.ai", "platform.claude.com", "console.anthropic.com", "openai.com", "www.openai.com", "platform.openai.com", "codex.openai.com", "www.chatgpt.com", "grok.com", "www.grok.com", "gemini.google.com", "aistudio.google.com",
  "makersuite.google.com", "notebooklm.google.com", "ml.googleapis.com", "inference.api.cohere.com", "cloud.cerebras.ai", "chat.mistral.ai", "chat.deepseek.com", "www.perplexity.ai", "api.openrouter.ai", "api.cursor.sh", "api2.cursor.sh", "api3.cursor.sh",
  "api.cursor.com", "api.githubcopilot.com",
];

/** The AI provider hosts: every host and host suffix (as `*.suffix`) of the model catalog, then AI_PROVIDER_PATTERNS; sorted, no duplicates. */
export function aiProviderBlock(): string[] {
  const rows = builtinModelCatalog().rows;
  return [...new Set([...modelHostBlockList(rows, []), ...modelHostSuffixBlockList(rows).flatMap((suffix) => [suffix, `*.${suffix}`]), ...AI_PROVIDER_PATTERNS])].sort();
}

/** The ONE list of AI provider hosts (see AI_PROVIDER_PATTERNS). */
export const AI_PROVIDER_BLOCK: readonly string[] = aiProviderBlock();

/** Whether `host` (lower case) is an AI provider host. */
export function isAiProviderHost(host: string): boolean {
  return AI_PROVIDER_BLOCK.some((entry) => sandboxDenyPatternCovers(entry, host));
}

/** What `open` may not reach by name: metadata and AI provider hosts. The gateway program carries this very list. */
export const EGRESS_OPEN_BLOCK: readonly string[] = [...METADATA_NAME_BLOCK, ...AI_PROVIDER_BLOCK];

/**
 * The open-phase resolver (owner 2026-11-30: no third-party DNS; the same AWS infrastructure in beta and prod). Names the VPC DNS firewall would refuse (a project's own hosts, everything in the open phase) are asked, by the gateway container only,
 * of a Route 53 Resolver INBOUND endpoint in a small separate VPC (`infra/lib/open-phase-resolver.ts`) that is peered with the install's VPC and has NO DNS firewall association: it answers any public name and logs every query. The install's own
 * resolver and its firewall are untouched (one resolver for every project, Lambda and Fargate task: nothing widens), and a sandbox cannot reach the endpoint (it only reaches the gateway). The addresses are fixed here so no setting has to travel
 * to the machines: the CDK creates the endpoint with exactly these, the gateway's configuration and the host's firewall rule (sandbox-egress.sh) use exactly these, and a test pins the three together.
 */
export const EGRESS_RESOLVER_VPC_CIDR = "10.43.0.0/24";
export const EGRESS_RESOLVER_SUBNETS: ReadonlyArray<{ readonly cidr: string; readonly address: string }> = [
  { cidr: "10.43.0.0/26", address: "10.43.0.10" },
  { cidr: "10.43.0.64/26", address: "10.43.0.74" },
];
export const EGRESS_RESOLVER_ADDRESSES: readonly string[] = EGRESS_RESOLVER_SUBNETS.map((subnet) => subnet.address);

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
/** A plain public-style name: two or more labels, a last label with a letter (so 127.1 and 2130706433 are never names). */
export function isPlainName(host: string): boolean {
  if (typeof host !== "string" || host.length === 0 || host.length > 253) return false;
  const labels = host.split(".");
  return labels.length >= 2 && labels.every((label) => LABEL.test(label)) && /[a-z]/u.test(labels[labels.length - 1]!);
}

const covers = (list: readonly string[], host: string): boolean => list.some((entry) => sandboxDenyPatternCovers(entry, host));

/** Whether the open phase (and so every phase) refuses this name by the fixed list. */
export function isOpenBlockedName(host: string): boolean { return covers(EGRESS_OPEN_BLOCK, host.toLowerCase()); }

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
/** The IPv4 ranges that are not a public address, as [first octets..., prefix bits]: this network, private, loopback, shared, link-local (metadata), documentation, benchmarking, relay, multicast and reserved. */
const RESERVED_V4: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0, 0, 0, 0, 8], [10, 0, 0, 0, 8], [100, 64, 0, 0, 10], [127, 0, 0, 0, 8], [169, 254, 0, 0, 16], [172, 16, 0, 0, 12], [192, 0, 0, 0, 24], [192, 0, 2, 0, 24], [192, 88, 99, 0, 24], [192, 168, 0, 0, 16],
  [198, 18, 0, 0, 15], [198, 51, 100, 0, 24], [203, 0, 113, 0, 24], [224, 0, 0, 0, 4], [240, 0, 0, 0, 4],
];
const v4Number = (a: number, b: number, c: number, d: number): number => (((a * 256 + b) * 256 + c) * 256 + d);
function reservedV4(a: number, b: number, c: number, d: number): boolean {
  const value = v4Number(a, b, c, d);
  return RESERVED_V4.some(([w, x, y, z, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(v4Number(w, x, y, z) / 2 ** (32 - bits)));
}
/** Whether an address is one the gateway never connects to: metadata (any spelling, v4-mapped v6 too), loopback, link-local, private, shared, reserved and multicast ranges, anything that is not a plain IPv4 or IPv6 text. */
export function isBlockedAddress(address: string): boolean {
  const text = String(address).trim().toLowerCase();
  if (METADATA_ADDRESS_BLOCK.includes(text)) return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(text);
  if (mapped !== null) return isBlockedAddress(mapped[1]!);
  // The gateway connects over IPv4 only: any other IPv6 answer is refused.
  const match = text.includes(":") ? null : V4.exec(text);
  if (match === null) return true;
  const parts = match.slice(1).map(Number) as [number, number, number, number];
  return parts.some((part) => part > 255) || reservedV4(parts[0], parts[1], parts[2], parts[3]);
}

// ---- the policy

const isPattern = (entry: string): boolean => entry.startsWith("*.");
const baseOf = (entry: string): string => (isPattern(entry) ? entry.slice(2) : entry);

/**
 * The hosts of a policy as the broker computes them from the project's whole list: lower-case, an exact host or `*.base`, nothing the Public Suffix List refuses (`isAllowedDomain`), nothing the open block list covers (an AI
 * provider or a metadata name can never be a project address), sorted, no duplicates, at most EGRESS_POLICY_HOSTS_MAX. An Amazon S3 name is kept only as an exact BUCKET host (the one lift the S3 deny allows, `isProjectAllowableS3Host`;
 * DEC 254zzz90: it is region-wide S3 for that project's sandboxes); a bare S3 service host and every wildcard over S3 are dropped. Anything else is dropped, never repaired.
 */
export function effectiveHosts(projectHosts: readonly string[] | undefined): string[] {
  const kept = new Set<string>();
  for (const raw of projectHosts ?? []) {
    const entry = typeof raw === "string" ? raw.toLowerCase() : "";
    if (projectHostKept(entry)) kept.add(entry);
  }
  return [...kept].sort().slice(0, EGRESS_POLICY_HOSTS_MAX);
}

function projectHostKept(entry: string): boolean {
  const base = baseOf(entry);
  // A name a wildcard would cover is judged by a name under it.
  const probe = isPattern(entry) ? `x.${base}` : entry;
  if (!isAllowedDomain(entry) || !isPlainName(base) || isOpenBlockedName(base) || isOpenBlockedName(probe)) return false;
  if (!isSandboxS3Name(base) && !isSandboxS3Name(probe)) return true;
  return !isPattern(entry) && isProjectAllowableS3Host(entry);
}

/** The extra blocked hosts of a policy: exact plain names, lower case, sorted, no duplicates, at most EGRESS_POLICY_BLOCKED_MAX; anything else is dropped. */
export function effectiveBlocked(blocked: readonly unknown[] | undefined): string[] {
  const kept = new Set<string>();
  for (const raw of blocked ?? []) if (typeof raw === "string" && isPlainName(raw.toLowerCase())) kept.add(raw.toLowerCase());
  return [...kept].sort().slice(0, EGRESS_POLICY_BLOCKED_MAX);
}

/** N2: the policy of one invocation, from its phase, the project's whole list and (for the open phase) the company's own model gateway hosts. */
export function effectiveEgress(input: { phase: EgressPhase; projectHosts: readonly string[] | undefined; blockedHosts?: readonly string[] | undefined }): EgressPolicy {
  const blocked = effectiveBlocked(input.blockedHosts);
  return { phase: input.phase, hosts: effectiveHosts(input.projectHosts), ...(blocked.length === 0 ? {} : { blocked }) };
}

/** What a worker does with the field it was sent: anything that does not read is closed, with no project hosts. */
export function normalizeEgressPolicy(value: unknown): EgressPolicy {
  if (typeof value !== "object" || value === null) return RESTRICTED_NO_HOSTS;
  const phase = (value as { phase?: unknown }).phase;
  const hosts = (value as { hosts?: unknown }).hosts;
  const rawBlocked = (value as { blocked?: unknown }).blocked;
  if ((phase !== "open" && phase !== "restricted") || !Array.isArray(hosts)) return RESTRICTED_NO_HOSTS;
  const blocked = effectiveBlocked(Array.isArray(rawBlocked) ? rawBlocked : undefined);
  return { phase, hosts: effectiveHosts(hosts.filter((host): host is string => typeof host === "string")), ...(blocked.length === 0 ? {} : { blocked }) };
}

/** The file for a policy at `now`: `open` carries the moment its lease ends. */
export function policyFileOf(policy: EgressPolicy, now: number): EgressPolicyFile {
  return { version: 1, phase: policy.phase, hosts: [...policy.hosts], ...(policy.blocked === undefined || policy.blocked.length === 0 ? {} : { blocked: [...policy.blocked] }), ...(policy.phase === "open" ? { notAfter: now + EGRESS_OPEN_MAX_MS } : {}) };
}

/** What the gateway makes of the file's text at `now`: anything that does not read exactly, or an `open` that has no future `notAfter` (or one further away than the lease), is closed with no project hosts. */
export function parsePolicyFile(text: string, now: number): EgressPolicy {
  if (typeof text !== "string" || text.length > EGRESS_POLICY_FILE_MAX_BYTES) return RESTRICTED_NO_HOSTS;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return RESTRICTED_NO_HOSTS; }
  if (typeof value !== "object" || value === null || (value as { version?: unknown }).version !== 1) return RESTRICTED_NO_HOSTS;
  const policy = normalizeEgressPolicy(value);
  if (policy.phase !== "open") return policy;
  const notAfter = (value as { notAfter?: unknown }).notAfter;
  return typeof notAfter === "number" && Number.isFinite(notAfter) && notAfter > now && notAfter <= now + EGRESS_OPEN_MAX_MS + 60_000 ? policy : { phase: "restricted", hosts: policy.hosts };
}

/** Whether `host` is one of the policy's project hosts (exactly, or under a `*.` entry: subdomains only, never the bare domain). */
export function projectCovers(hosts: readonly string[], host: string): boolean {
  return hosts.some((entry) => (isPattern(entry) ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1 : host === entry));
}

/** Why a name is refused to a sandbox: fixed words, never the repository's or the person's text. The gateway shows them where it can speak (an HTTP refusal body on port 80, the text a refused port answers with) and logs the code everywhere. */
export const EGRESS_REFUSALS = ["not_a_name", "metadata", "ai_provider", "company_gateway", "registry", "s3", "private_address", "blocked_name", "upstream"] as const;
export type EgressRefusal = (typeof EGRESS_REFUSALS)[number];
export const EGRESS_REFUSAL_WORDS: Record<EgressRefusal, string> = {
  not_a_name: "Blocked by Rovara: this is not a web address Rovara can reach.",
  metadata: "Blocked by Rovara: cloud metadata addresses cannot be reached from this machine.",
  ai_provider: "Blocked by Rovara: AI provider addresses cannot be reached from this machine. Model calls go through Rovara's own AI route.",
  company_gateway: "Blocked by Rovara: the company's own AI gateway cannot be reached from this machine. Model calls go through Rovara's own AI route.",
  registry: "Blocked by Rovara: image registries cannot be reached from this machine.",
  s3: "Blocked by Rovara: this storage address is not on the project's allowed addresses.",
  private_address: "Blocked by Rovara: this name points at a private or reserved address.",
  blocked_name: "Blocked by Rovara: this name is an alias for an address that cannot be reached from this machine.",
  upstream: "Blocked by Rovara: this name could not be looked up.",
};
/** Only web traffic (80 and 443) is forwarded in any phase. The gateway also LISTENS on these common other ports of its sandbox address and answers a connection with EGRESS_PORT_WORDS and a close, so a client that dials one says why instead of hanging. */
export const EGRESS_REFUSED_PORTS: readonly number[] = [21, 22, 23, 25, 110, 143, 465, 587, 993, 995, 1433, 3306, 5432, 5672, 6379, 8080, 8443, 9092, 9200, 11211, 27017];
export const EGRESS_PORT_WORDS = "Blocked by Rovara: this machine can only reach web addresses on ports 80 and 443; any other port is not allowed.";

/**
 * THE setting (owner 2026-11-30): whether the AI provider hosts (and the company's own model gateway hosts) are refused to a sandbox in the RESTRICTED phase, that is on every normal task step. OFF until Product AI stage 3 (the worker's
 * model egress through the Product AI route) is live; the Product AI lane flips this one constant to `true`. Cloud metadata is refused in every phase whatever this says, and the open (Get ready) phase refuses the AI hosts from day one.
 * The gateway program carries the value (written in from here); `egressJudge` takes it as an option so a test can run both states.
 */
export const RESTRICTED_BLOCKS_AI_PROVIDERS = false;

export type EgressLookup = "host" | "gate";
export interface EgressVerdict {
  readonly allowed: boolean;
  /** Where the name is looked up: the host's resolver (the VPC firewall's base list) or the gateway's own resolver path (the open-phase resolver). */
  readonly route?: EgressLookup;
  /** What let it through, for the live-tunnel sweep: `open`, a `project` host, or the `base` list (the host resolver decides). */
  readonly kind?: "open" | "project" | "base";
  /** Why it was refused (only when `allowed` is false). */
  readonly reason?: EgressRefusal;
}
const denied = (reason: EgressRefusal): EgressVerdict => ({ allowed: false, reason });

/**
 * The typed reference of the gateway's name judgement for a SANDBOX, before any lookup. Every phase: metadata is refused; the AI providers and the company's own gateways in the open phase, and in the restricted phase when RESTRICTED_BLOCKS_AI_PROVIDERS is on. `restricted`: the registry deny always; an S3 name only when the project lists that exact host; a project host (exact, or under its `*.`) is looked
 * up by the gateway itself; any other name is left to the host's resolver (the base list), exactly as before. `open`: every plain name except the open block list, looked up by the gateway itself.
 */
export function egressJudge(policy: EgressPolicy, host: string, options: { restrictedBlocksAi?: boolean } = {}): EgressVerdict {
  if (!isPlainName(host)) return denied("not_a_name");
  // Cloud metadata in EVERY phase. The AI providers (model calls go through Rovara's own AI route, never straight out) and the company's own AI gateways: in the open phase always, in the restricted phase when RESTRICTED_BLOCKS_AI_PROVIDERS is on.
  if (covers(METADATA_NAME_BLOCK, host)) return denied("metadata");
  const aiRefusal = policy.phase === "open" || (options.restrictedBlocksAi ?? RESTRICTED_BLOCKS_AI_PROVIDERS) ? aiRefusalOf(policy, host) : undefined;
  if (aiRefusal !== undefined) return denied(aiRefusal);
  // AI-STORES V3-4: the company's own AI gateways (a project's own address, the company's own endpoint) are refused in EVERY phase: the restricted phase lets any other name through to the host's resolver, so a gateway name must be refused by name.
  if ((policy.blocked ?? []).includes(host)) return denied("company_gateway");
  if (policy.phase === "open") return { allowed: true, route: "gate", kind: "open" };
  if (covers(SANDBOX_REGISTRY_DENY, host)) return denied("registry");
  const exact = policy.hosts.includes(host);
  if (covers(SANDBOX_S3_DENY, host) && !exact) return denied("s3");
  return exact || projectCovers(policy.hosts, host) ? { allowed: true, route: "gate", kind: "project" } : { allowed: true, route: "host", kind: "base" };
}

function aiRefusalOf(policy: EgressPolicy, host: string): EgressRefusal | undefined {
  if (isAiProviderHost(host)) return "ai_provider";
  return (policy.blocked ?? []).includes(host) ? "company_gateway" : undefined;
}
