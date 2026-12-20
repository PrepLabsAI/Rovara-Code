import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main as qualificationCli } from "../../packages/verifier/src/install-qualification-cli.js";
import {
  QUALIFICATION_FAILURE_CODE, QUALIFICATION_FAILURE_MAX_BYTES, QUALIFICATION_FAILURE_MAX_CODES, QUALIFICATION_FAILURE_MAX_DETAIL, QUALIFICATION_FAILURE_MAX_DETAIL_CODES, QualificationStageError,
  WebApiQualificationRejected, boundQualificationCodes, failureDetailCodes, qualificationFailureOf, redactedFailureDetail, summarizeProbeObservation,
} from "../../packages/verifier/src/install-qualification-failure.js";
import { fakeLinuxEnvironment, fakeProbeRunner, goodWebApiObservation, webApiChallenge } from "../support/web-api-qualification.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function scratch() { const dir = await mkdtemp(join(tmpdir(), "qualification-failure-")); dirs.push(dir); return dir; }

/** What api-egress-denial-v1 observed on a Docker 25 host: the app's lookup never reached the sinkhole. */
const docker25Observation = { collectorStatus: "FAILED" as const, runReason: "observed-application-test-failure", failedAssertionKinds: ["http-status"], unmockedCalls: { sinkhole: 0, mocked: 0 } };

describe("the qualification failure report", () => {

  it("reports the stage of any other error, and its message only redacted, as detail codes", () => {
    const secret = "AKIAIOSFODNN7EXAMPLE /home/node/.ssh/id_rsa Bearer abc123";
    for (const [error, fallback, stage] of [
      [new Error(secret), "challenge-invalid", "challenge-invalid"],
      [new QualificationStageError("host-identity-mismatch", new Error(secret)), "qualification-failed", "host-identity-mismatch"],
      ["a thrown string", "runner-config-invalid", "runner-config-invalid"],
      [new QualificationStageError("Not A Code: /etc/passwd", new Error(secret)), "qualification-failed", "internal"],
    ] as const) {
      const failure = qualificationFailureOf(error, fallback);
      expect(failure.stage).toBe(stage);
      expect(failure.reasons).toEqual([]);
      expect(failure.summary.length).toBeGreaterThan(0);
      for (const code of failure.summary) expect(code).toMatch(/^detail-[1-6]:[a-z0-9-]+$/);
      expect(JSON.stringify(failure)).not.toMatch(/akia|ssh|abc123|passwd|home|\/etc|iosfodnn/i);
    }
    // A rejection says what it says in its codes and carries no message.
    expect(qualificationFailureOf(new WebApiQualificationRejected(["probe-wrong-cause:a"], ["a:sinkhole-0"]), "x")).toEqual({ schemaVersion: "runtime-install-failure/v1", stage: "qualification-rejected", reasons: ["probe-wrong-cause:a"], summary: ["a:sinkhole-0"] });
  });

  it("keeps what an error says of itself, so a stage failure can be diagnosed from the stored failure (the manifest's own refusal)", () => {
    const message = "installed runtime manifest exceeds its limit of 16384 files while reading packages worker dist";
    const failure = qualificationFailureOf(new QualificationStageError("manifest-unavailable", new Error(message)), "qualification-failed");
    expect(failure).toEqual({ schemaVersion: "runtime-install-failure/v1", stage: "manifest-unavailable", reasons: [],
      summary: ["detail-1:installed-runtime-manifest-exceeds-its-limit-of", "detail-2:16384-files-while-reading-packages-worker-dist"] });
    for (const code of [failure.stage, ...failure.summary]) expect(code).toMatch(QUALIFICATION_FAILURE_CODE);
  });

  it("writes the detail as at most six codes of at most 48 characters a part, packed by whole words, and none for a message with no words", () => {
    const words = Array.from({ length: 80 }, (_, index) => `word${index}`).join(" ");
    const codes = failureDetailCodes(new Error(words));
    expect(codes.length).toBeGreaterThanOrEqual(5);
    expect(codes.length).toBeLessThanOrEqual(QUALIFICATION_FAILURE_MAX_DETAIL_CODES);
    codes.forEach((code, index) => { expect(code).toMatch(QUALIFICATION_FAILURE_CODE); expect(code.startsWith(`detail-${index + 1}:`)).toBe(true); expect(code.split(":")[1]!.length).toBeLessThanOrEqual(48); });
    // Chunks end at a word boundary: every chunk is whole words.
    for (const code of codes) expect(code.split(":")[1]!.split("-").every((word) => /^word\d+$/.test(word))).toBe(true);
    // A long run is a token: it is replaced, never let through or split into pieces of itself.
    expect(failureDetailCodes(new Error(`bad ${"a1".repeat(50)} end`))).toEqual(["detail-1:bad-redacted-end"]);
    expect(failureDetailCodes(new Error("   \u202e  "))).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(failureDetailCodes(new Error(words))))).toBeLessThanOrEqual(QUALIFICATION_FAILURE_MAX_BYTES);
  });

  describe("the detail line", () => {
    const DETAIL_ALPHABET = /^[A-Za-z0-9 .,:;()<>_=-]{1,240}$/;
    it("replaces quoted text, URLs, e-mail, anything with a slash, IPs and credential-shaped text, and keeps the words around them", () => {
      const cases: ReadonlyArray<readonly [string, RegExp, string]> = [
        ["ENOENT: no such file or directory, lstat '/opt/agentx/packages/worker/dist/x.js'", /opt|agentx|x\.js/, "ENOENT: no such file or directory, lstat <value>"],
        ["Invalid input: expected \"digest\" got \"3f1a-secret-looking-value\"", /secret-looking|3f1a/, "Invalid input: expected <value> got <value>"],
        ["fetch failed for https://user:pw@internal.example.com:8443/path?x=1 (retry)", /internal|user|pw|8443/, "fetch failed for <url> (retry)"],
        ["owner is someone@example.com, host 10.0.12.7", /someone|example|10\.0/, "owner is <email> host <ip>"],
        ["unauthorized token=abc.def-ghi, then Authorization: Basic dXNlcjpwYXNz", /abc\.def|dXNlcjpwYXNz/, "unauthorized token <redacted>, then Authorization <redacted>"],
        ["bad key AKIAIOSFODNN7EXAMPLE and abcdef0123456789abcdef0123456789abcdef01", /AKIA|0123456789abcdef/, "bad key <redacted>"],
        ["JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2ln rejected", /eyJ|c2ln/, "JWT <redacted> rejected"],
        ["at async run (file.js:10:5)\n    at next (other.js:1:1)", /\n|file\.js|other\.js/, "at async run (<host>:10:5) at next (<host>:1:1)"],
      ];
      for (const [message, leaked, expected] of cases) {
        const detail = redactedFailureDetail(new Error(message));
        expect(detail, message).toBe(expected);
        expect(detail).not.toMatch(leaked);
        expect(detail).toMatch(DETAIL_ALPHABET);
      }
    });

    // Hostile messages, each with what must never reach the stored failure or the operator's alert. The cases are by shape (a secret, a host, a path, an address, a credential
    // word and its value), not one per redaction rule, so a rule that is dropped or narrowed lets at least one of them through.
    const HOSTILE: ReadonlyArray<readonly [string, readonly string[]]> = [
      // Token shapes are built from parts, so the repository holds no string a secret scanner takes for a real token.
      [`${"gh"}p_1234567890abcdefghijABCDEFGHIJ123456 failed`, ["ghp", "1234567890"]],
      ["token ghp_abcDEF123 bad", ["ghp", "abcdef123"]],
      [`${"xo"}xb-12345678901-123456789012-AbCdEfGhIjKlMnOpQrStUvWx`, ["xoxb", "12345678901", "abcdefgh"]],
      ["sk-ant-api03-abcdefghijklmnopqrstu", ["sk-ant", "abcdefghij"]],
      ["AKIAIOSFODNN7EXAMPLE secret wJalrXUtnFEMI K7MDENG bPxRfiCYEXAMPLEKEY", ["akia", "wjalr", "k7mdeng", "bpxrfi"]],
      ["aws_secret_access_key=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", ["wjalr"]],
      ["password: hunter2 at host db.internal.acme-customer.com:5432", ["hunter2", "acme", "internal"]],
      ["Expected string, received number at challenge.secret abcdef0123456789abcdef0123456789", ["abcdef0123"]],
      ["ENOENT: no such file or directory, open C:\\Users\\alice\\secrets.txt", ["alice", "users", "secrets"]],
      ["connect ECONNREFUSED 10.0.12.34:443", ["10-0", "12-34"]],
      ["connect ECONNREFUSED [fd00::1]:443", ["fd00"]],
      ["spawn failed at 2001:db8:85a3:0:0:8a2e:370:7334 after 3 tries", ["2001", "db8", "85a3", "8a2e", "7334"]],
      ["Unexpected token in JSON at position 12: {\"secret\":\"s3cr3t\"", ["s3cr3t"]],
      ["unterminated \"quote secretvalue123 here", ["value123"]],
      ["secret value is hunter2", ["hunter2"]],
      ["the session cookie: sid42abc expired", ["sid42abc"]],
      ["x-api-key hunter2hunter2", ["hunter2"]],
      ["Authorization:Bearer abc.def", ["abc", "def"]],
      ["mongodb+srv user:pass@cluster0.example.net", ["pass", "cluster0", "example"]],
      ["login user:pass@host refused", ["pass", "host"]],
      ["getaddrinfo ENOTFOUND api.internal.example-customer.io", ["example", "customer", "internal"]],
      ["challenge secret 4f9c2a1b8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b", ["4f9c2a1b"]],
      ["hex 4f9c2a1b8e7d6c5b4a3f2e1d0c9b8a7 split 6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b", ["4f9c2a1b", "6e5d4c3b"]],
      ["a 16-character run Zq8xLm2Pw9Rt4Vn7 is a token", ["zq8xlm2p"]],
      ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", ["eyj", "sig"]],
      ["sig=AbC123%2Bxyz%3D&X-Amz-Signature=abcdef", ["abc123", "2bxyz", "abcdef"]],
    ];
    it("lets nothing secret, no host, path or address through, in the line or in its codes, for every hostile message", () => {
      for (const [message, secrets] of HOSTILE) {
        const detail = redactedFailureDetail(new Error(message)) ?? "";
        const codes = failureDetailCodes(new Error(message)).join(" ");
        if (detail !== "") expect(detail, message).toMatch(DETAIL_ALPHABET);
        for (const secret of secrets) {
          expect(detail.toLowerCase(), `${message} -> ${detail}`).not.toContain(secret.replaceAll("-", "."));
          expect(codes, `${message} -> ${codes}`).not.toContain(secret.toLowerCase());
        }
        for (const code of failureDetailCodes(new Error(message))) expect(code).toMatch(QUALIFICATION_FAILURE_CODE);
      }
    });

    it("still says what a fixed message of this code base says (the manifest's refusal names its bound and its tree)", () => {
      expect(redactedFailureDetail(new Error("installed runtime manifest exceeds its limit of 2097152 bytes while reading node_modules e2e")))
        .toBe("installed runtime manifest exceeds its limit of 2097152 bytes while reading node_modules e2e");
    });

    it("is at most 240 characters of the fixed alphabet, whatever the message holds, and absent when nothing is left", () => {
      const noisy = `${"é\u0000\u202e<script>{\"a\":1}`$(rm -rf)\\ ".repeat(300)}end`;
      const detail = redactedFailureDetail(new Error(noisy))!;
      expect(detail.length).toBeLessThanOrEqual(QUALIFICATION_FAILURE_MAX_DETAIL);
      expect(detail).toMatch(DETAIL_ALPHABET);
      expect(redactedFailureDetail(new Error("x ".repeat(5_000)))!.length).toBeLessThanOrEqual(QUALIFICATION_FAILURE_MAX_DETAIL);
      for (const empty of [new Error(""), new Error("   "), new Error("\u0000\u202e"), 7, null, undefined, { message: "not an error" }]) expect(redactedFailureDetail(empty), typeof empty).toBeUndefined();
      // Quotes and backslashes never survive, so the line is a plain JSON string wherever it goes.
      expect(JSON.stringify(redactedFailureDetail(new Error("a \\ b `c d` e")))).toBe('"a <path> b <value> e"');
    });
  });

  it("keeps only strings of the code grammar, at most 16 of them", () => {
    const free = ["Free text with spaces", "UPPER:case", "a:b:c", "has/slash", "with\nnewline", "ok:", ":ok", "", "x".repeat(49), "AKIAIOSFODNN7EXAMPLE", "token=abc", 7, null, { a: 1 }];
    const good = Array.from({ length: 30 }, (_, index) => `probe-wrong-cause:probe-${index}`);
    const bounded = boundQualificationCodes([...free, ...good], ["api-egress-denial-v1:sinkhole-0"]);
    // The budget is shared: the reasons take it first, but keep a place for the summary codes there are (here one).
    expect(bounded.reasons).toEqual(good.slice(0, QUALIFICATION_FAILURE_MAX_CODES - 2));
    expect(bounded.summary).toEqual(["api-egress-denial-v1:sinkhole-0"]);
    const fewer = boundQualificationCodes(["probe-wrong-cause:a", ...free], ["a:sinkhole-0", "bad code"]);
    expect(fewer).toEqual({ reasons: ["probe-wrong-cause:a"], summary: ["a:sinkhole-0"] });
    for (const code of [...bounded.reasons, ...fewer.reasons, ...fewer.summary]) expect(code).toMatch(QUALIFICATION_FAILURE_CODE);
  });

  it("keeps the summary when every one of the 15 required probes is rejected (the reasons alone would fill the budget)", () => {
    const probes = Array.from({ length: 15 }, (_, index) => `web-probe-${index}-v1`);
    const reasons = probes.map((probe, index) => `${index < 8 ? "positive-probe-failed" : "probe-wrong-cause"}:${probe}`);
    const observation = { ...goodWebApiObservation("web-csv-positive-v1"), collectorStatus: null, runUnavailableReason: "image-missing" };
    const summary = probes.flatMap((probe) => summarizeProbeObservation(probe, observation));
    const failure = qualificationFailureOf(new WebApiQualificationRejected(reasons, summary), "qualification-failed");
    // Stage, reasons and summary together are still at most 16 codes, and the summary says why the first probes failed.
    expect(1 + failure.reasons.length + failure.summary.length).toBeLessThanOrEqual(QUALIFICATION_FAILURE_MAX_CODES);
    expect(failure.reasons.length).toBeGreaterThan(0);
    expect(failure.summary.length).toBeGreaterThanOrEqual(2);
    expect(failure.summary).toContain("web-probe-0-v1:collector-none");
    expect(failure.summary).toContain("web-probe-0-v1:unavailable-image-missing");
    // Fewer summary codes than the reserve leave the rest of the room to the reasons.
    const one = boundQualificationCodes(reasons, ["web-probe-0-v1:collector-none"]);
    expect(one.reasons).toHaveLength(QUALIFICATION_FAILURE_MAX_CODES - 2);
    expect(one.summary).toEqual(["web-probe-0-v1:collector-none"]);
    // No summary at all leaves the reasons the whole budget, as before.
    expect(boundQualificationCodes(reasons, []).reasons).toHaveLength(QUALIFICATION_FAILURE_MAX_CODES - 1);
  });

  it("names a build image that is not on the host as itself, apart from a runner that stopped", () => {
    const base = goodWebApiObservation("web-csv-positive-v1");
    expect(summarizeProbeObservation("web-csv-positive-v1", { ...base, collectorStatus: null, runUnavailableReason: "image-missing" })).toContain("web-csv-positive-v1:unavailable-image-missing");
    expect(summarizeProbeObservation("web-csv-positive-v1", { ...base, collectorStatus: null, runUnavailableReason: "executor-failed" })).toContain("web-csv-positive-v1:unavailable-executor-failed");
  });

  it("stays inside 2 KB whatever the codes are", () => {
    const longest = (index: number) => `${"a".repeat(40)}${String(index).padStart(2, "0")}:${"b".repeat(48)}`;
    const bounded = boundQualificationCodes(Array.from({ length: 100 }, (_, index) => longest(index)), Array.from({ length: 100 }, (_, index) => longest(index + 100)));
    expect(bounded.reasons.length + bounded.summary.length).toBeLessThanOrEqual(QUALIFICATION_FAILURE_MAX_CODES - 1);
    const codes = [...bounded.reasons, ...bounded.summary];
    expect(Buffer.byteLength(JSON.stringify(codes))).toBeLessThanOrEqual(QUALIFICATION_FAILURE_MAX_BYTES);
    // The code length bound alone keeps 16 codes under 2 KB; the byte bound is the second line of defence for a longer code length.
    expect(codes.length).toBe(QUALIFICATION_FAILURE_MAX_CODES - 1);
  });

  it("summarizes a probe by enums and counters only, never by its free text", () => {
    const base = goodWebApiObservation("web-egress-denial-v1");
    const summary = summarizeProbeObservation("web-egress-denial-v1", { ...base, collectorStatus: null, runUnavailableReason: "Build failed: /home/node/secret", runReason: "unmocked-external-call",
      failedAssertionKinds: ["csv", "http-status", "json", "text"], blockedHosts: ["probe.example.com", "169.254.169.254"], buildExitCode: 7, unmockedCalls: { sinkhole: 2, mocked: 1 } });
    // The path text is not a known reason: it is `other`, whatever it says.
    expect(summary).toEqual(["web-egress-denial-v1:collector-none", "web-egress-denial-v1:unavailable-other", "web-egress-denial-v1:run-unmocked-external-call",
      "web-egress-denial-v1:assert-csv", "web-egress-denial-v1:assert-http-status", "web-egress-denial-v1:assert-json", "web-egress-denial-v1:sinkhole-2", "web-egress-denial-v1:mocked-1", "web-egress-denial-v1:build-exit-7"]);
    for (const code of summary) expect(code).toMatch(QUALIFICATION_FAILURE_CODE);
    expect(summary.join(" ")).not.toMatch(/example\.com|169\.254|secret|home/);
  });
});

describe("the qualification CLI's --failure-out", () => {
  const web = (extra: Record<string, unknown> = {}) => ({ environment: { EXECUTOR_IMAGE: "executor:test" }, host: { platform: "linux", arch: "x64" }, ...extra });
  async function files() {
    const dir = await scratch();
    await writeFile(join(dir, "challenge.json"), JSON.stringify(webApiChallenge(Date.now())));
    return { dir, args: ["--profile", "linux-x64-web-api-v1", "--challenge-file", join(dir, "challenge.json"), "--evidence-root", dir, "--out", join(dir, "proposal.json"), "--failure-out", join(dir, "failure.json")] };
  }

  it("writes the rejection's reason codes and probe facts to a private new file, and still fails", async () => {
    const { dir, args } = await files();
    await expect(qualificationCli(args, web({ qualificationEnvironment: fakeLinuxEnvironment(Date.now()),
      createProbeRunner: () => fakeProbeRunner({ "api-egress-denial-v1": docker25Observation }).runProbe }))).rejects.toThrow(/probe-wrong-cause:api-egress-denial-v1/);
    const text = await readFile(join(dir, "failure.json"), "utf8");
    expect(JSON.parse(text)).toEqual({ schemaVersion: "runtime-install-failure/v1", stage: "qualification-rejected", reasons: ["probe-wrong-cause:api-egress-denial-v1"],
      summary: expect.arrayContaining(["api-egress-denial-v1:sinkhole-0", "api-egress-denial-v1:collector-failed"]) as string[] });
    expect((await stat(join(dir, "failure.json"))).mode & 0o777).toBe(0o600);
    await expect(stat(join(dir, "proposal.json"))).rejects.toThrow();
  });

  it("writes the stage and the redacted message of a manifest that could not be taken, and keeps the full message in the log", async () => {
    const { dir, args } = await files();
    const message = "installed runtime manifest exceeds its limit of 16384 files while reading packages worker dist";
    const tooBig = () => Promise.reject(new Error(`${message} (/opt/agentx/secret-path AKIAIOSFODNN7EXAMPLE)`));
    await expect(qualificationCli(args, web({ qualificationEnvironment: fakeLinuxEnvironment(Date.now(), { observeManifest: tooBig }), createProbeRunner: () => fakeProbeRunner({}).runProbe })))
      .rejects.toThrow(/AKIAIOSFODNN7EXAMPLE/);
    const failure = JSON.parse(await readFile(join(dir, "failure.json"), "utf8")) as { stage: string; reasons: string[]; summary: string[] };
    expect(failure).toEqual({ schemaVersion: "runtime-install-failure/v1", stage: "manifest-unavailable", reasons: [],
      summary: ["detail-1:installed-runtime-manifest-exceeds-its-limit-of", "detail-2:16384-files-while-reading-packages-worker-dist", "detail-3:path-redacted"] });
    expect(JSON.stringify(failure)).not.toMatch(/akia|secret|opt/i);
  });

  it("writes nothing without the option, and never overwrites a file that exists", async () => {
    const { dir, args } = await files();
    const without = args.slice(0, -2);
    await expect(qualificationCli(without, web({ createProbeRunner: () => { throw new Error("x"); } }))).rejects.toThrow();
    await expect(stat(join(dir, "failure.json"))).rejects.toThrow();
    await writeFile(join(dir, "failure.json"), "kept");
    await expect(qualificationCli(args, web({ createProbeRunner: () => { throw new Error("x"); } }))).rejects.toThrow("x");
    expect(await readFile(join(dir, "failure.json"), "utf8")).toBe("kept");
  });
});
