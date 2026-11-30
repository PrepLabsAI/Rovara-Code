// NETWORK-B round 2 (review M1, M3): what a project's allowed address may be. One function (`checkAddress`) is the rule for the person's route, the approval gate's Allow and any later reader, so these probes run
// it directly, and then through the route and the store: AI model hosts and the project's production deny list are refused on every door, public suffixes, cloud-provider apexes and shared hosts are refused,
// a pattern is `*.` and a name only, and a pattern that is accepted matches every name under it and never the name itself, never an S3 name, and never satisfies the registry check.
import { describe, expect, it } from "vitest";
import { TestEnvironmentBodySchema, hostMatchesDomain, projectMetaKey, testEnvDigest, type AuditEvent, type AuditSink, type TestEnvironmentBody } from "@agentx/contracts";
import { PROJECT_ADDRESSES_WORDS, PROJECT_WILDCARDS_LIMIT } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { addressesRoute } from "../../packages/broker/src/aws/addresses-routes.js";
import { effectiveProjectAddresses, readAddresses, readEffectiveAddresses } from "../../packages/broker/src/core/addresses/store.js";
import { EXTRA_MODEL_API_HOSTS, checkAddress } from "../../packages/broker/src/core/addresses/host-rules.js";
import { SETUP_HOST_REFUSAL_WORDS } from "../../packages/broker/src/core/setup-agent/host-refusal.js";
import { PUBLIC_SUFFIX_LIST_COMMIT, getPublicSuffixRules, isProjectAllowableS3Host, projectAllowedS3Hosts } from "@agentx/contracts";
import { readFileSync } from "node:fs";
import { documentOf } from "../../packages/broker/src/core/test-env/deps.js";
import { testEnvLatestKey, testEnvRevisionKey } from "../../packages/broker/src/core/test-env/environment.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY;
const PROJECT = "shop";
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const W = PROJECT_ADDRESSES_WORDS;

const prodEnvironment = (hosts: string[]): TestEnvironmentBody => TestEnvironmentBodySchema.parse({
  tier: "sandbox",
  repos: [{ repositoryId: "svc", setupCommands: [], checks: [{ id: "unit", label: "Unit", command: { cwd: "service", executable: "pytest", args: [], timeoutSeconds: 600 }, kind: "test" }] }],
  roundBudgetMin: 30, selection: { method: "coverage_map", alwaysRun: [], fullSuiteOn: [] }, nightly: { enabled: false, cronUtc: "0 6 * * *", branch: "main" },
  services: [], data: { seeds: [], generator: "faker_seeded", seed: 1 }, accounts: [], prodDeny: { accountIds: [], hosts, arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false },
});

async function world(prodDenyHosts?: string[]) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(ORG, PROJECT), entityType: "PROJECT_META", companyId: ORG, project: PROJECT, incarnationRevision: 1, status: "active" } });
  if (prodDenyHosts !== undefined) {
    const environment = prodEnvironment(prodDenyHosts);
    await store.put({ item: documentOf({ ...testEnvRevisionKey(ORG, PROJECT, 1), entityType: "TEST_ENV_REVISION", orgId: ORG, project: PROJECT, revision: 1, approvedAt: new Date(NOW - 1000).toISOString(), approvedBy: "person_a", digest: testEnvDigest(environment), requestId: "request-1", lessSafe: [], environment }) });
    await store.put({ item: { ...testEnvLatestKey(ORG, PROJECT), entityType: "TEST_ENV_LATEST", orgId: ORG, project: PROJECT, revision: 1, digest: testEnvDigest(environment) } });
  }
  const staged: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { staged.push(event); return []; }, record: async () => undefined };
  let revision = 0;
  const add = async (host: string, fileDomains: string[] = []) => {
    const done = await addressesRoute({ action: "add", store, audit, now: () => NOW, orgId: ORG, project: PROJECT, fileDomains, personId: "person-1", mayChange: async () => true, body: { host, expectedRevision: revision } });
    if ("changed" in done && done.changed) revision = done.revision;
    return done;
  };
  return { store, staged, add };
}
const refusal = async (promise: Promise<unknown>): Promise<string> => promise.then(() => "done", (error: Error) => error.message.replace(/^[A-Z_]+: /u, ""));

describe("checkAddress: what is refused, in fixed words", () => {
  const refused: Array<[string, string]> = [
    // the review's M1 probes: AI model hosts
    ["api.openai.com", SETUP_HOST_REFUSAL_WORDS.model_host], ["api.anthropic.com", SETUP_HOST_REFUSAL_WORDS.model_host], ["bedrock-runtime.us-east-1.amazonaws.com", SETUP_HOST_REFUSAL_WORDS.model_host],
    ["bedrock-agent-runtime.eu-west-1.amazonaws.com", SETUP_HOST_REFUSAL_WORDS.model_host], ["aiplatform.googleapis.com", SETUP_HOST_REFUSAL_WORDS.model_host], ["my-res.openai.azure.com", SETUP_HOST_REFUSAL_WORDS.model_host],
    ["*.openai.com", SETUP_HOST_REFUSAL_WORDS.model_host], ["*.azure.com", SETUP_HOST_REFUSAL_WORDS.model_host],
    // public suffixes and provider apexes (M3 rules 3 and 4)
    ["co.uk", W.publicSuffix], ["*.co.uk", W.publicSuffix], ["*.com", SETUP_HOST_REFUSAL_WORDS.not_a_host], ["*", W.badPattern], ["*.*", W.badPattern], ["amazonaws.com", W.provider], ["*.amazonaws.com", W.provider],
    ["*.us-east-1.amazonaws.com", W.publicSuffix], ["*.windows.net", W.provider], ["*.d.codeartifact.us-east-1.amazonaws.com", W.provider], ["*.s3.us-east-1.amazonaws.com", W.publicSuffix], ["*.cloudfront.net", SETUP_HOST_REFUSAL_WORDS.raw_storage],
    ["*.run.app", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["*.googleusercontent.com", W.provider], ["*.githubusercontent.com", W.publicSuffix],
    // shared and anyone-creatable hosts
    ["attacker-bucket.s3.us-west-2.amazonaws.com", W.sharedHost], ["abc123.execute-api.us-east-1.amazonaws.com", SETUP_HOST_REFUSAL_WORDS.raw_storage],
    ["foo.us-east-1.elb.amazonaws.com", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["myapp.azurecontainerapps.io", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["svc-abc.a.run.app", SETUP_HOST_REFUSAL_WORDS.raw_storage],
    ["*.blob.core.windows.net", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["*.github.io", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["*.ngrok.io", SETUP_HOST_REFUSAL_WORDS.tunnel],
    // address numbers, private names, metadata
    ["*.10.0.0.1.nip.io", SETUP_HOST_REFUSAL_WORDS.ip_in_name], ["*.internal", SETUP_HOST_REFUSAL_WORDS.private_name], ["169.254.169.254", SETUP_HOST_REFUSAL_WORDS.address_literal], ["instance-data", SETUP_HOST_REFUSAL_WORDS.not_a_host],
    ["metadata.google.internal", SETUP_HOST_REFUSAL_WORDS.private_name], ["ec2-1-2-3-4.compute-1.amazonaws.com", SETUP_HOST_REFUSAL_WORDS.ip_in_name],
    // form: the `*` is the whole first label and only there
    ["a.*.example.com", W.badPattern], ["*example.com", W.badPattern], ["a*.example.com", W.badPattern], ["*.*.example.com", W.badPattern], ["*.example.*", W.badPattern], ["example.com*", W.badPattern],
    // not a plain name
    ["user@host.com", W.notPlain], ["host.com:443", W.notPlain], ["example.com/x", W.notPlain], ["https://example.com", W.notPlain], ["exämple.com", W.notPlain], ["Kelvin.example.com", W.notPlain], ["ｅxample.com", W.notPlain],
  ];
  it.each(refused)("refuses %s", (host, words) => {
    const checked = checkAddress(host);
    expect(checked.ok, host).toBe(false);
    if (!checked.ok) expect(checked.words, host).toBe(words);
  });
  it("refuses the path-style S3 host and every other probe not listed with words above (a public suffix or an S3 name, whichever the list says first)", () => {
    for (const host of ["s3.us-west-2.amazonaws.com", "s3.amazonaws.com", "bucket.s3.amazonaws.com", "s3-accelerate.amazonaws.com", "b.s3-website-us-east-1.amazonaws.com"]) expect(checkAddress(host).ok, host).toBe(false);
  });

  it("accepts a plain name, a pattern over a registrable name, and a punycode name (flagged international); upper case and one trailing dot are read as lower case without it", () => {
    expect(checkAddress("packages.example.com")).toEqual({ ok: true, host: "packages.example.com", pattern: false, international: false });
    expect(checkAddress("Packages.Example.COM.")).toEqual({ ok: true, host: "packages.example.com", pattern: false, international: false });
    expect(checkAddress("*.example.com")).toEqual({ ok: true, host: "*.example.com", pattern: true, international: false });
    expect(checkAddress("*.example.co.uk")).toMatchObject({ ok: true, pattern: true });
    expect(checkAddress("xn--pple-43d.com")).toEqual({ ok: true, host: "xn--pple-43d.com", pattern: false, international: true });
    expect(checkAddress("*.xn--80ak6aa92e.com")).toMatchObject({ ok: true, pattern: true, international: true });
  });

  it("refuses a name or a pattern that is on, or would cover, the project's production deny list, and a name an AI model sandbox deny list holds", () => {
    const deny = { accountIds: [], hosts: ["db.prod.example.com", "*.internal-prod.example.net"], arnPrefixes: [] };
    for (const host of ["db.prod.example.com", "*.prod.example.com", "*.example.com", "x.internal-prod.example.net", "*.internal-prod.example.net"]) {
      const checked = checkAddress(host, deny);
      expect(checked, host).toEqual({ ok: false, words: SETUP_HOST_REFUSAL_WORDS.production });
    }
    expect(checkAddress("packages.example.org", deny).ok).toBe(true);
    expect(checkAddress("*.example.org", deny).ok).toBe(true);
    expect(checkAddress("models.exampledeps.dev", undefined, ["models.exampledeps.dev"])).toEqual({ ok: false, words: SETUP_HOST_REFUSAL_WORDS.model_host });
  });
});

// NETWORK-B round 3 (review R1): matching covers every depth, so a wildcard over a base with a public suffix ANYWHERE beneath it covers every tenant of that suffix. The list is the vendored, versioned one in the contracts
// package (no network at run time), and the rule is read from it: any entry, ICANN or PRIVATE, that equals the base or ends with `.<base>` refuses the wildcard.
describe("round 3 R1: a wildcard over a base that has a public suffix beneath it", () => {
  it("pins the vendored list: one commit, named in the file's own header, with no fetch in it", () => {
    expect(PUBLIC_SUFFIX_LIST_COMMIT).toBe("4018bd98001399ebff682f401664d469787ed7eb");
    const source = readFileSync(new URL("../../packages/contracts/src/public-suffix-rules.ts", import.meta.url), "utf8");
    expect(source).toContain(`Commit: ${PUBLIC_SUFFIX_LIST_COMMIT}`);
    expect(source).toContain(`blob/${PUBLIC_SUFFIX_LIST_COMMIT}/public_suffix_list.dat`);
    expect(source).not.toMatch(/\bfetch\(|https?:\/\/[^\s]*\.dat["'`]\s*\)/u);
    expect(getPublicSuffixRules().size).toBe(10360);
  });

  const reviewProbes = ["railway.app", "fastly.net", "amazoncognito.com", "scw.cloud", "platform.sh", "ovh.net", "databricksapps.com", "usgovcloudapi.net", "sagemaker.aws", "fedoraproject.org", "crm.dev", "reclaim.cloud", "ply.gg", "webaccel.jp"];
  it.each(reviewProbes)("refuses *.%s (a list entry sits under it) with the public-suffix or provider words, and the list really has one", (base) => {
    expect([...getPublicSuffixRules()].some((rule) => rule === base || rule.replace(/^\*\./u, "").endsWith(`.${base}`)), `${base} has a rule beneath it`).toBe(true);
    const checked = checkAddress(`*.${base}`);
    expect(checked.ok, base).toBe(false);
    if (!checked.ok) expect([W.publicSuffix, W.provider, SETUP_HOST_REFUSAL_WORDS.raw_storage, SETUP_HOST_REFUSAL_WORDS.tunnel, SETUP_HOST_REFUSAL_WORDS.not_a_host]).toContain(checked.words);
  });

  it("refuses a wildcard over EVERY name that has a list entry at or beneath it (the whole list, both sections), unless another rule gave a refusal first", () => {
    const rules = [...getPublicSuffixRules()].filter((rule) => !rule.startsWith("!"));
    const bases = new Set<string>();
    for (const rule of rules) { const labels = rule.replace(/^\*\./u, "").split("."); for (let start = 0; start < labels.length; start += 1) bases.add(labels.slice(start).join(".")); }
    const accepted = [...bases].filter((base) => /^[a-z0-9.-]+$/u.test(base) && !base.includes("..") && checkAddress(`*.${base}`).ok);
    expect(accepted).toEqual([]);
    expect(bases.size).toBeGreaterThan(5000);
  });

  it("still accepts a wildcard over a base nothing is beneath, and the same names as exact hosts", () => {
    for (const host of ["*.example.com", "*.a.example.com", "*.example.co.uk", "*.acme.dev", "*.shop.example.org"]) expect(checkAddress(host), host).toMatchObject({ ok: true, pattern: true });
    for (const host of ["railway.app", "api.railway.app", "x.fastly.net"]) expect(checkAddress(host).ok === (host !== "railway.app"), host).toBe(true);
  });
});

describe("round 3 should-fix: model APIs, shared names, service endpoints", () => {
  it("refuses every AI model API on the one list (and the review's two), as an exact host and as a wildcard over its parent, in the model-host words", () => {
    expect(EXTRA_MODEL_API_HOSTS).toEqual(expect.arrayContaining(["api.deepseek.com", "api.x.ai", "api.perplexity.ai", "api.fireworks.ai", "api.moonshot.ai", "dashscope.aliyuncs.com"]));
    expect(new Set(EXTRA_MODEL_API_HOSTS).size).toBe(EXTRA_MODEL_API_HOSTS.length);
    for (const host of EXTRA_MODEL_API_HOSTS) {
      expect(host, "lower case, plain").toMatch(/^[a-z0-9.-]+$/u);
      expect(checkAddress(host), host).toEqual({ ok: false, words: SETUP_HOST_REFUSAL_WORDS.model_host });
      expect(checkAddress(host.toUpperCase() + "."), host).toEqual({ ok: false, words: SETUP_HOST_REFUSAL_WORDS.model_host });
      const parent = host.split(".").slice(1).join(".");
      const wildcard = checkAddress(`*.${parent}`);
      expect(wildcard.ok, `*.${parent}`).toBe(false);
    }
    expect(checkAddress("*.deepseek.com")).toEqual({ ok: false, words: SETUP_HOST_REFUSAL_WORDS.model_host });
    expect(checkAddress("*.x.ai")).toEqual({ ok: false, words: SETUP_HOST_REFUSAL_WORDS.model_host });
    expect(checkAddress("docs.deepseek.com").ok, "a vendor's other hosts are not model hosts").toBe(true);
  });

  const sharedNames: Array<[string, string]> = [
    ["*.wordpress.com", W.provider], ["*.firebaseio.com", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["myapp.firebaseio.com", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["firebaseio.com", SETUP_HOST_REFUSAL_WORDS.raw_storage],
    ["*.github.dev", SETUP_HOST_REFUSAL_WORDS.tunnel], ["*.app.github.dev", SETUP_HOST_REFUSAL_WORDS.tunnel], ["x-1234.app.github.dev", SETUP_HOST_REFUSAL_WORDS.tunnel], ["*.gitpod.io", SETUP_HOST_REFUSAL_WORDS.tunnel],
    ["*.stackblitz.io", SETUP_HOST_REFUSAL_WORDS.tunnel], ["*.cloudapp.azure.com", SETUP_HOST_REFUSAL_WORDS.raw_storage], ["vm1.eastus.cloudapp.azure.com", SETUP_HOST_REFUSAL_WORDS.raw_storage],
  ];
  it.each(sharedNames)("refuses %s", (host, words) => { expect(checkAddress(host)).toEqual({ ok: false, words }); });

  it("refuses an exact AWS service endpoint (the credential picks the account, not the host), in any region, partition or form", () => {
    const hosts = ["sqs.us-east-1.amazonaws.com", "sns.eu-west-1.amazonaws.com", "logs.us-east-1.amazonaws.com", "dynamodb.us-west-2.amazonaws.com", "sts.amazonaws.com", "sts.us-east-1.amazonaws.com", "iot.us-east-1.amazonaws.com",
      "abc123.appsync-api.us-east-1.amazonaws.com", "x.awsapprunner.com", "branch.d1abc.amplifyapp.com", "myenv.us-east-1.elasticbeanstalk.com", "ssm.cn-north-1.amazonaws.com.cn", "ecr.us-east-1.amazonaws.com", "codeartifact.us-east-1.amazonaws.com",
      "x.us-east-1.sagemaker.aws", "ssm.us-gov-west-1.amazonaws.com", "foo.on.aws"];
    for (const host of hosts) { const checked = checkAddress(host); expect(checked.ok, host).toBe(false); }
    for (const host of hosts.filter((h) => h.endsWith(".amazonaws.com") && !h.includes(".sagemaker."))) expect(checkAddress(host), host).toMatchObject({ ok: false });
  });

  it("still allows the registry hosts a build pulls from: CodeArtifact and ECR (but never a wildcard over them)", () => {
    for (const host of ["acme-123456789012.d.codeartifact.us-east-1.amazonaws.com", "123456789012.dkr.ecr.us-east-1.amazonaws.com", "api.ecr.us-east-1.amazonaws.com"] ) expect(checkAddress(host), host).toMatchObject({ ok: true, pattern: false });
    for (const host of ["*.d.codeartifact.us-east-1.amazonaws.com", "*.dkr.ecr.us-east-1.amazonaws.com", "*.ecr.us-east-1.amazonaws.com"]) expect(checkAddress(host).ok, host).toBe(false);
  });
});

describe("the route: the same rules on the typed door, whatever the caller passes", () => {
  it("refuses AI model hosts with the model-host words, and writes nothing", async () => {
    const w = await world();
    for (const host of ["api.openai.com", "api.anthropic.com", "bedrock-runtime.us-east-1.amazonaws.com", "*.openai.com"]) expect(await refusal(w.add(host)), host).toBe(SETUP_HOST_REFUSAL_WORDS.model_host);
    expect((await readAddresses(w.store, ORG, PROJECT)).addresses).toEqual([]);
    expect(w.staged).toEqual([]);
  });

  it("refuses a host on the project's own production deny list (read from its approved test environment), and one that a pattern would cover; another host still passes", async () => {
    const w = await world(["db.prod.example.com", "*.live.example.net"]);
    expect(await refusal(w.add("db.prod.example.com"))).toBe(SETUP_HOST_REFUSAL_WORDS.production);
    expect(await refusal(w.add("a.live.example.net"))).toBe(SETUP_HOST_REFUSAL_WORDS.production);
    expect(await refusal(w.add("*.prod.example.com"))).toBe(SETUP_HOST_REFUSAL_WORDS.production);
    expect(await w.add("packages.example.com")).toMatchObject({ host: "packages.example.com", changed: true });
  });

  it("refuses to allow anything when the project's approved test environment is damaged (never guesses an empty deny list)", async () => {
    const w = await world();
    await w.store.put({ item: { ...testEnvLatestKey(ORG, PROJECT), entityType: "TEST_ENV_LATEST", orgId: ORG, project: PROJECT, revision: 3, digest: "x" } });
    expect(await refusal(w.add("packages.example.com"))).toMatch(/could not be read/u);
    expect((await readAddresses(w.store, ORG, PROJECT)).addresses).toEqual([]);
  });

  it("accepts a pattern and says so (and the punycode flag), lists it flagged, audits it as a pattern, and keeps it apart from the project's own S3 hosts", async () => {
    const w = await world();
    expect(await w.add("*.Example.com")).toEqual({ host: "*.example.com", revision: 1, changed: true, pattern: true });
    expect(await w.add("xn--pple-43d.com")).toEqual({ host: "xn--pple-43d.com", revision: 2, changed: true, international: true });
    expect(w.staged.map((event) => event.details)).toEqual([{ host: "*.example.com", via: "person", pattern: true }, { host: "xn--pple-43d.com", via: "person", international: true }]);
    const view = await addressesRoute({ action: "read", store: w.store, audit: { stage: () => [], record: async () => undefined }, now: () => NOW, orgId: ORG, project: PROJECT, fileDomains: [], personId: "p", mayChange: async () => false });
    expect((view as { addresses: unknown[] }).addresses).toMatchObject([{ host: "*.example.com", pattern: true }, { host: "xn--pple-43d.com", international: true }]);
  });

  it("holds at most PROJECT_WILDCARDS_LIMIT patterns; an exact host still fits after that", async () => {
    const w = await world();
    for (let i = 0; i < PROJECT_WILDCARDS_LIMIT; i += 1) await w.add(`*.site${String(i)}.example.com`);
    expect(await refusal(w.add("*.one-more.example.com"))).toBe(W.wildcardsFull);
    expect(await w.add("exact.example.com")).toMatchObject({ changed: true });
  });
});

describe("what an accepted pattern means to the readers", () => {
  it("covers every name under it, at any depth, and never the name itself", () => {
    const list = ["*.example.com"];
    expect(hostMatchesDomain("a.example.com", list)).toBe(true);
    expect(hostMatchesDomain("a.b.example.com", list)).toBe(true);
    expect(hostMatchesDomain("example.com", list)).toBe(false);
    expect(hostMatchesDomain("notexample.com", list)).toBe(false);
  });

  it("is never an S3 lift: a pattern is no bucket host, and nothing in an address list that could be a pattern is lifted", () => {
    expect(isProjectAllowableS3Host("*.s3.us-east-1.amazonaws.com")).toBe(false);
    expect(projectAllowedS3Hosts(["*.example.com", "*.s3.us-east-1.amazonaws.com"])).toEqual([]);
  });

  it("is left out of the list the registry credential check reads (exact hosts only), and stays in the list every other reader reads", async () => {
    const w = await world();
    await w.add("*.example.com");
    await w.add("registry.example.org");
    expect(await readEffectiveAddresses(w.store, ORG, PROJECT, ["*.file.example.net"])).toEqual(["*.example.com", "*.file.example.net", "registry.example.org"]);
    expect(await readEffectiveAddresses(w.store, ORG, PROJECT, ["*.file.example.net"], { exactOnly: true })).toEqual(["*.file.example.net", "registry.example.org"]);
    expect(effectiveProjectAddresses(undefined, { addresses: [{ host: "*.a.example.com", via: "person", by: "p", at: "2026-11-30T12:00:00.000Z" }] }, { exactOnly: true })).toEqual([]);
  });

  it("another company's project sees none of it", async () => {
    const w = await world();
    await w.add("*.example.com");
    const other = "org_other0001" as typeof ORG;
    expect(await readEffectiveAddresses(w.store, other, PROJECT, [])).toEqual([]);
  });
});
