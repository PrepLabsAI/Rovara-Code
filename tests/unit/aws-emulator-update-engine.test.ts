// The weekly engine updater (scripts/aws-emulator/update-engine.ts, verify-engine-package.sh, repin-foundation.ts, .github/workflows/aws-emulator-update.yml): which release it picks, that a bad signature stops it,
// that each rewrite touches exactly the pins it names, and that the workflow never holds a cloud credential, never merges and never skips the signature check.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FORK_COUNT_FILES, UpdateError, candidateReleases, diffTables, forkServiceCount, peeledTagCommit, pickNewestSigned, releasePatch, rewriteBuildPins, rewriteCount, rewriteForkGenPins, rewriteGenPins, setForkModelsSha,
  type ReleaseInfo,
} from "../../scripts/aws-emulator/update-engine.js";
import { HOSTED_AWS_EMULATOR_BUILD } from "../../packages/contracts/src/hosted-aws-emulator.js";
import { ENGINE_COMMIT, ENGINE_VERSION, SCORES_SHA256_GZ, SCORES_SHA256_JSON } from "../../scripts/aws-emulator/gen-service-table.js";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const release = (tag: string, extra: Partial<ReleaseInfo> = {}): ReleaseInfo => ({ tag_name: tag, draft: false, prerelease: false, assets: [{ name: "scores.json.gz", browser_download_url: "https://example.invalid/s" }], ...extra });
const H64 = "a".repeat(64);
const H40 = "c".repeat(40);

describe("which release is newest and signed", () => {
  it("reads a release number and refuses anything else", () => {
    expect(releasePatch("1.0.1222")).toBe(1222);
    for (const bad of ["1.0.x", "1.1.5", "2.0.1", "1.0.123456", "v1.0.5", ""]) expect(releasePatch(bad), bad).toBeUndefined();
  });

  it("lists published releases newer than the pin, newest first, only with a scores asset", () => {
    const releases = [
      release("v1.0.1217"), release("v1.0.1221"), release("v1.0.1222"), release("v1.0.1219", { draft: true }), release("v1.0.1220", { prerelease: true }),
      release("v1.0.1223", { assets: [] }), release("nightly-1.0.1224"), release("v1.0.1218"),
    ];
    expect(candidateReleases(releases, "1.0.1217").map((candidate) => candidate.version)).toEqual(["1.0.1222", "1.0.1221", "1.0.1218"]);
    expect(candidateReleases(releases, "1.0.1222")).toEqual([]);
    expect(() => candidateReleases(releases, "latest")).toThrow(UpdateError);
  });

  it("reads the commit an annotated or a lightweight tag names", () => {
    const annotated = "4548\trefs/tags/v1.0.5\n10e3\trefs/tags/v1.0.5^{}\n";
    expect(peeledTagCommit(annotated, "v1.0.5")).toBe("10e3");
    expect(peeledTagCommit("77aa\trefs/tags/v1.0.5\n", "v1.0.5")).toBe("77aa");
    expect(peeledTagCommit("", "v1.0.5")).toBeUndefined();
  });

  it("takes the newest candidate that verifies, skipping only the ones not published yet", () => {
    const verified: string[] = [];
    const picked = pickNewestSigned([{ version: "1.0.1223" }, { version: "1.0.1222" }, { version: "1.0.1221" }], (version) => {
      verified.push(version);
      return version === "1.0.1223" ? { kind: "not-published" } : { kind: "verified", sha256: H64 };
    });
    expect(picked).toEqual({ version: "1.0.1222", debSha256: H64, skipped: ["1.0.1223"] });
    expect(verified).toEqual(["1.0.1223", "1.0.1222"]);
    expect(pickNewestSigned([{ version: "1.0.1223" }], () => ({ kind: "not-published" }))).toBeUndefined();
  });

  it("never walks past a package that is published but does not verify (the check throws, the pick propagates it)", () => {
    expect(() => pickNewestSigned([{ version: "1.0.1223" }, { version: "1.0.1222" }], (version) => {
      if (version === "1.0.1223") throw new UpdateError("did NOT verify");
      return { kind: "verified", sha256: H64 };
    })).toThrow(/did NOT verify/u);
    expect(() => pickNewestSigned([{ version: "1.0.1223" }], () => ({ kind: "verified", sha256: "not-a-hash" }))).toThrow(UpdateError);
  });
});

describe("the rewrites touch exactly the pins they name", () => {
  const genPins = { version: "1.0.1300", commit: H40, scoresGzSha256: "d".repeat(64), scoresJsonSha256: "e".repeat(64) };

  it("moves the four pins of the table generator, and only those", () => {
    const before = read("scripts/aws-emulator/gen-service-table.ts");
    const after = rewriteGenPins(before, genPins);
    const changed = after.split("\n").filter((line, index) => line !== before.split("\n")[index]);
    expect(changed).toHaveLength(4);
    expect(after).toContain('export const ENGINE_VERSION = "1.0.1300";');
    expect(after).toContain(`export const ENGINE_COMMIT = "${H40}";`);
    expect(() => rewriteGenPins(before, { ...genPins, version: "1.0.x" })).toThrow(UpdateError);
    expect(() => rewriteGenPins(before.replace(/^export const ENGINE_COMMIT.*$/mu, ""), genPins)).toThrow(/ENGINE_COMMIT/u);
  });

  it("moves the package sha256 and the fork commit of the build pins, and refuses a malformed value", () => {
    const before = read("packages/contracts/src/hosted-aws-emulator.ts");
    const after = rewriteBuildPins(before, { debSha256: H64, forkCommit: H40 });
    expect(after).toContain(`engineDebSha256: "${H64}",`);
    expect(after).toContain(`forkCommit: "${H40}",`);
    expect(after.split("\n").filter((line, index) => line !== before.split("\n")[index])).toHaveLength(2);
    expect(() => rewriteBuildPins(before, { debSha256: "abc" })).toThrow(UpdateError);
    expect(() => rewriteBuildPins(before, { forkCommit: "abc" })).toThrow(UpdateError);
  });

  it("moves the fork generator's pins, empties its models pin until the generator names it, then sets it", () => {
    const main = [
      "const (", `\tpinTableSHA  = "${"1".repeat(64)}"`, `\tpinModelsSHA = "${"2".repeat(64)}"`, '\tpinEngine    = "aws-emulator@1.0.1217"', `\tpinCommit    = "${"3".repeat(40)}"`, ")", "",
    ].join("\n");
    const moved = rewriteForkGenPins(main, { tableSha256: H64, engine: "aws-emulator@1.0.1300", commit: H40 });
    expect(moved).toContain(`pinTableSHA  = "${H64}"`);
    expect(moved).toContain('pinModelsSHA = ""');
    expect(moved).toContain('pinEngine    = "aws-emulator@1.0.1300"');
    expect(setForkModelsSha(moved, "f".repeat(64))).toContain(`pinModelsSHA = "${"f".repeat(64)}"`);
    expect(() => setForkModelsSha(main, "f".repeat(64))).toThrow(/pinModelsSHA/u);
    expect(() => rewriteForkGenPins("nothing", { tableSha256: H64, engine: "aws-emulator@1.0.1300", commit: H40 })).toThrow(UpdateError);
  });

  it("changes the service count the fork states, and stops when a file does not state it", () => {
    expect(FORK_COUNT_FILES).toContain("front/planned_test.go");
    expect(forkServiceCount("\tif len(keys) != 457 {\n")).toBe(457);
    expect(() => forkServiceCount("nothing")).toThrow(UpdateError);
    expect(rewriteCount("if len(keys) != 457 {\n want 457 (x)", 457, 460, "front/planned_test.go")).toBe("if len(keys) != 460 {\n want 460 (x)");
    expect(() => rewriteCount("(4570 services)", 457, 460, "x")).toThrow(/not stated/u); // never part of a longer number
  });
});

describe("the table diff names what moved", () => {
  const row = (key: string, extra: Record<string, unknown> = {}) => ({ key, protocols: ["restJson1"], signingName: key, opCount: 3, notImplementedCount: 0, behavioralScore: 0.9, wireScore: 0.9, ...extra });
  it("reports added and removed services, protocol and score changes", () => {
    const oldTable = { engine: "aws-emulator@1.0.1", services: [row("s3"), row("old"), row("sqs")], sharedSigningNames: {} };
    const newTable = { engine: "aws-emulator@1.0.2", services: [row("s3", { behavioralScore: 0.95 }), row("new"), row("sqs", { protocols: ["restJson1", "rpcv2Cbor"] })], sharedSigningNames: { a: ["x"] } };
    const text = diffTables(oldTable, newTable);
    expect(text).toContain("Engine: aws-emulator@1.0.1 -> aws-emulator@1.0.2");
    expect(text).toContain("Services added: 1 (new)");
    expect(text).toContain("Services removed: 1 (old)");
    expect(text).toContain("Protocol set changed: 1 (sqs)");
    expect(text).toContain("Behavioral score changed: 1 (s3)");
    expect(text).toContain("Shared signing names changed: yes");
    expect(text).toContain("- s3: 0.9 -> 0.95");
  });
});

describe("the signature check (verify-engine-package.sh) has no way round", () => {
  const SCRIPT = new URL("../../scripts/aws-emulator/verify-engine-package.sh", import.meta.url).pathname;
  const temp = (): string => { const root = mkdtempSync(join(tmpdir(), "verify-engine-")); roots.push(root); return root; };

  it("refuses a malformed release number, a malformed fingerprint and a directory that is not empty", () => {
    const dir = temp();
    expect(spawnSync(SCRIPT, ["latest", join(dir, "a"), "A".repeat(40), "https://example.invalid"], { encoding: "utf8" }).status).toBe(2);
    expect(spawnSync(SCRIPT, ["1.0.1", join(dir, "b"), "abc", "https://example.invalid"], { encoding: "utf8" }).status).toBe(2);
    writeFileSync(join(dir, "stray"), "x");
    expect(spawnSync(SCRIPT, ["1.0.1", dir, "A".repeat(40), "https://example.invalid"], { encoding: "utf8" }).status).toBe(2);
  });

  it("is the one place the package is checked: it fails closed on every step and has no skip, no `|| true`, no ignored failure", () => {
    const text = read("scripts/aws-emulator/verify-engine-package.sh");
    expect(text).toContain("set -euo pipefail");
    expect(text).toMatch(/gpgv --status-fd 3 --keyring \.\/pinned-key\.gpg/u);
    expect(text).toMatch(/VALIDSIG/u);
    expect(text).toMatch(/is not the pinned one/u);
    expect(text).not.toMatch(/\|\| true|--no-verify|SKIP|skip-verify|--insecure|curl -k/u);
  });

  it("the pinned signer, the generator and the Containerfile agree on one release and one key", () => {
    expect(HOSTED_AWS_EMULATOR_BUILD.engineSignerFingerprint).toMatch(/^[0-9A-F]{40}$/u);
    expect(HOSTED_AWS_EMULATOR_BUILD.engineDebSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(HOSTED_AWS_EMULATOR_BUILD.forkCommit).toMatch(/^[0-9a-f]{40}$/u);
    expect(ENGINE_VERSION).toMatch(/^1\.0\.[0-9]{1,5}$/u);
    expect(ENGINE_COMMIT).toMatch(/^[0-9a-f]{40}$/u);
    expect(SCORES_SHA256_GZ).toMatch(/^[0-9a-f]{64}$/u);
    expect(SCORES_SHA256_JSON).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("the weekly workflow", () => {
  const workflow = read(".github/workflows/aws-emulator-update.yml");

  it("runs weekly and by hand, and nothing else", () => {
    expect(workflow).toMatch(/^on:\n {2}workflow_dispatch:/mu);
    expect(workflow).toMatch(/^ {2}schedule:\n {4}- cron: "[0-9]+ [0-9]+ \* \* [0-6]"$/mu);
    expect(workflow).not.toMatch(/^ {2}(push|pull_request|pull_request_target|merge_group):/mu);
  });

  it("holds no cloud credential and never merges", () => {
    expect(workflow).not.toMatch(/id-token|aws-actions|AWS_ACCESS_KEY|AWS_SECRET|AWS_ROLE|role-to-assume|configure-aws-credentials/iu);
    expect(workflow).not.toMatch(/gh pr merge|--auto|enable-auto-merge|automerge|--admin|push --force|push -f|--force-with-lease/iu);
    expect(workflow).not.toMatch(/pull_request_target/u);
  });

  it("uses the signature check, names its two tokens only as secrets, and opens a labelled PR for review", () => {
    expect(workflow).toContain("bash scripts/aws-emulator/weekly-update.sh");
    expect(read("scripts/aws-emulator/weekly-update.sh")).toMatch(/UPDATE="node scripts\/aws-emulator\/update-engine\.ts"[\s\S]*\$UPDATE resolve --out/u);
    expect(workflow).not.toMatch(/--skip|continue-on-error/u);
    expect([...workflow.matchAll(/secrets\.([A-Z0-9_]+)/gu)].map((match) => match[1]).filter((name) => name !== "GITHUB_TOKEN").sort()).toEqual(["ROVARA_CODE_PR_TOKEN", "ROVARA_LOCAL_AWS_FORK_TOKEN"]);
    const script = read("scripts/aws-emulator/weekly-update.sh");
    expect(script).toContain('--label "$LABEL" --label full-ci');
    expect(script).toContain('LABEL="emulator-update"');
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/mu);
  });

  it("uses only first-party actions, each pinned by its full commit id, and the Go release of the image build", () => {
    const uses = [...workflow.matchAll(/uses: ([^\s]+)/gu)].map((match) => match[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action, action).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/u);
    const containerfileGo = /^FROM docker\.io\/library\/golang:([0-9.]+)-/mu.exec(read("environments/local-aws/Containerfile"))?.[1];
    expect(workflow).toContain(`go-version: "${String(containerfileGo)}"`);
  });

  it("gives the two write tokens only to the publish step, which runs no build, test or fork code", () => {
    const steps = workflow.split(/^ {6}- /mu).slice(1);
    const withToken = steps.filter((step) => /ROVARA_CODE_PR_TOKEN|ROVARA_LOCAL_AWS_FORK_TOKEN/u.test(step));
    expect(withToken).toHaveLength(1);
    expect(withToken[0]).toMatch(/run: bash scripts\/aws-emulator\/weekly-update\.sh publish\n/u);
    expect(withToken[0]).toContain("if: ${{ !inputs.dry_run }}");
    expect(workflow).toMatch(/run: bash scripts\/aws-emulator\/weekly-update\.sh prepare\n/u);
    const script = read("scripts/aws-emulator/weekly-update.sh");
    const publish = script.slice(script.indexOf('if [ "$PHASE" = publish ]; then'), script.indexOf("# ---- 1. one update pull request at a time"));
    expect(publish.length).toBeGreaterThan(0);
    expect(publish).toMatch(/exit 0\nfi\n*$/u);
    const publishCommands = publish.replace(/<<EOF\n[\s\S]*?\nEOF\n/u, "\n").split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n"); // the fork PR body names the checks
    expect(publishCommands).not.toMatch(/\b(npm|npx|node|go|vitest|tsc|source|eval|bash)\b|\$UPDATE|^\s*\. /mu);
    expect(publish).toContain('git_as "$FORK_TOKEN" -C "$FORK" push origin');
    expect(script).toMatch(/GIT_CONFIG_KEY_1="core\.hooksPath" GIT_CONFIG_VALUE_1="\/dev\/null"/u);
    expect(script).not.toMatch(/git -c "?http\.[^ ]*extraheader/u); // a token never goes on a command line
    // the prepare phase refuses to run with a write token in its environment
    const run = spawnSync("bash", [new URL("../../scripts/aws-emulator/weekly-update.sh", import.meta.url).pathname, "prepare"], { encoding: "utf8", env: { ...process.env, ROVARA_CODE_PR_TOKEN: "x" } });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/must not be given a write token/u);
  });

  it("is run by one script that never merges, never pushes forcibly and names no AWS command", () => {
    const script = read("scripts/aws-emulator/weekly-update.sh");
    const commands = script.split("\n").filter((line) => !line.trimStart().startsWith("echo ") && !line.trimStart().startsWith("#")).join("\n"); // the pull request body (echo lines) names the controller's AWS steps
    expect(commands).not.toMatch(/gh pr merge|--auto\b|--admin|push (-f|--force)|--force-with-lease|\baws (s3|ecr|codebuild|cloudformation|sts)\b|cdk deploy/u);
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain("scripts/aws-emulator/repin-foundation.ts");
  });
});
