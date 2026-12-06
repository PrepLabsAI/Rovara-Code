// The security review is scaled by what the change touches (owner decision 2026-12-06). The tier is decided from the change tier's own predicates (no second classifier), recorded on the task, sent to the security reviewer,
// and the blocking rules follow it. Sample diffs go through the real `tierFromDiff` and then `securityTierOf`.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WorkflowFlowSchema, WorkflowReviewContextSchema, createCandidateManifest, securityScopeSentence, type ObjectStorage } from "@agentx/contracts";
import { tierFromDiff, type TierFile } from "../../packages/broker/src/core/decisions/change-tier.js";
import { recordSecurityReview, securityRecordFor, securityRecordOf, securityTierOf } from "../../packages/broker/src/core/decisions/security-tier.js";
import { WORKSPACE_DIFF_ARTIFACT, artifactRowKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { operationKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { checksViewOf } from "../../packages/broker/src/core/task-view/checks.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { change } from "@agentx/contracts";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { reviewWorld, startReviewStep, workflowAt, TASK_ID, WORKSPACE_ID } from "../support/f4-pins-world.js";
import { plain } from "../support/second-review-world.js";

const AT = "2026-12-06T12:00:00.000Z";
const patch = "@@ -1,1 +1,1 @@\n-a\n+b";
const file = (path: string, extra: Partial<TierFile> = {}): TierFile => ({ path, status: "modified", additions: 1, deletions: 1, patch, ...extra });

/** A sample diff, classified the way the broker does it: the change tier from the files, then the security tier from the paths and that tier. */
function classify(files: TierFile[], complete = true) {
  const tier = tierFromDiff({ files, complete }, { headSha: "a".repeat(40), at: AT });
  return securityTierOf({ paths: files.map((entry) => entry.path), complete, tier });
}

describe("the security tier of a sample diff", () => {
  it("a README only change is a light check: docs-only", () => {
    expect(classify([file("README.md", { patch: "@@ -1,1 +1,1 @@\n-Old title\n+New title" })])).toMatchObject({ level: "light", code: "docs_only", reason: "docs-only change" });
  });

  it("a tests only change is a light check: test-only", () => {
    expect(classify([file("tests/unit/cart.test.ts"), file("tests/fixtures/cart.json")])).toMatchObject({ level: "light", code: "tests_only", reason: "test-only change" });
  });

  it("docs and tests together stay light, and a test about auth is still a test", () => {
    expect(classify([file("docs/guide.md", { patch: "@@ -1,1 +1,1 @@\n-Old\n+New" }), file("tests/unit/auth-session.test.ts")])).toMatchObject({ level: "light", code: "docs_and_tests_only" });
  });

  it("ordinary code gets the normal review", () => {
    expect(classify([file("src/cart/total.ts")])).toMatchObject({ level: "normal", code: "ordinary_code" });
    expect(classify([file("src/cart/total.ts"), file("tests/unit/cart.test.ts")])).toMatchObject({ level: "normal" });
  });

  it("an auth file, a payment file and a permissions file get the full review", () => {
    expect(classify([file("src/auth/login.ts")])).toMatchObject({ level: "full", code: "sensitive_area" });
    expect(classify([file("src/billing/refund.ts")])).toMatchObject({ level: "full", code: "sensitive_area" });
    expect(classify([file("src/iam/policy.ts")])).toMatchObject({ level: "full" });
  });

  it("package.json, a lock file and a package source setting get the full review", () => {
    expect(classify([file("package.json")])).toMatchObject({ level: "full", code: "dependency_manifest" });
    expect(classify([file("package-lock.json")])).toMatchObject({ level: "full", code: "dependency_manifest" });
    expect(classify([file("requirements.txt")])).toMatchObject({ level: "full", code: "dependency_manifest" });
    expect(classify([file(".npmrc")])).toMatchObject({ level: "full", code: "secret_or_package_source" });
  });

  it("infrastructure, CI and an environment file get the full review", () => {
    expect(classify([file("infra/main.tf")])).toMatchObject({ level: "full", code: "infra" });
    expect(classify([file("Dockerfile")])).toMatchObject({ level: "full", code: "infra" });
    expect(classify([file(".github/workflows/ci.yml")])).toMatchObject({ level: "full", code: "ci_or_hook" });
    expect(classify([file(".env.production")])).toMatchObject({ level: "full", code: "secret_or_package_source" });
  });

  it("network, command execution and user data get the full review", () => {
    expect(classify([file("src/net/http-client.ts")])).toMatchObject({ level: "full", code: "network" });
    expect(classify([file("src/runtime/shell-runner.ts")])).toMatchObject({ level: "full", code: "command_execution" });
    expect(classify([file("src/users/profile-export.ts")])).toMatchObject({ level: "full", code: "user_data" });
  });

  it("a test fixture that is an environment file or a manifest is not light, and a docs file in an auth folder is not light", () => {
    expect(classify([file("tests/fixtures/.env")])).toMatchObject({ level: "full" });
    expect(classify([file("tests/fixtures/package.json")])).toMatchObject({ level: "full" });
    expect(classify([file("src/auth/README.md", { patch: "@@ -1,1 +1,1 @@\n-Old\n+New" })])).toMatchObject({ level: "full" });
  });

  it("a file under a test folder that the CI runs (a script, a binary, a runner setup or config, a helper) is not light: the light check reads only for a secret or a dangerous file type", () => {
    for (const path of ["tests/run.sh", "tests/bin/helper", "tests/fixtures/payload.exe", "tests/globalSetup.js", "tests/conftest.py", "tests/jest.config.js", "tests/e2e/global-setup.ts", "tests/helpers/token.ts", "tests/ci/run.js"]) {
      expect(classify([file(path)]), path).toMatchObject({ level: "normal", code: "ordinary_code" });
    }
    expect(classify([file("tests/unit/cart.test.ts"), file("tests/run.sh")])).toMatchObject({ level: "normal" });
    expect(classify([file("tests/unit/cart.test.ts"), file("tests/fixtures/cart.json"), file("tests/unit/test_cart.py"), file("tests/unit/cart_test.go")])).toMatchObject({ level: "light" });
  });

  it("unknown is never light: an unreadable, incomplete or empty change is the full review", () => {
    expect(securityTierOf({ paths: undefined, complete: false })).toMatchObject({ level: "full", code: "unreadable_change" });
    expect(classify([file("README.md")], false)).toMatchObject({ level: "full", code: "unreadable_change" });
    expect(securityTierOf({ paths: [], complete: true })).toMatchObject({ level: "full" });
  });

  it("a documents-only list whose diff tier is not plain prose, or marks a secret-like text, is not light", () => {
    const paths = ["README.md"];
    const tier = (codes: string[], level: "small" | "standard" | "risky", source: "diff" | "estimate" = "diff") => ({ level, source, reasons: codes.map((code) => ({ code })) });
    expect(securityTierOf({ paths, complete: true, tier: tier(["docs_not_plain"], "standard") })).toMatchObject({ level: "normal" });
    expect(securityTierOf({ paths, complete: true, tier: tier(["secret_like_text"], "risky") })).toMatchObject({ level: "full", code: "tier_secret_like_text" });
    expect(securityTierOf({ paths, complete: true, tier: tier([], "risky") })).toMatchObject({ level: "full", code: "tier_risky" });
    // An estimate (read before the code existed) neither raises nor lowers it: the paths of the saved diff decide.
    expect(securityTierOf({ paths, complete: true, tier: tier(["sensitive_path"], "risky", "estimate") })).toMatchObject({ level: "light" });
  });

  it("MDX, a docs build's setup and a docs site page the diff did not clear are not light: they get the normal review", () => {
    expect(classify([file("docs/guide.mdx")])).toMatchObject({ level: "normal" });
    expect(classify([file("README.mdx")])).toMatchObject({ level: "normal" });
    for (const path of ["docusaurus.config.ts", "mkdocs.yml", "docs/.vitepress/config.mts", "docs/.vitepress/theme/notes.md", ".storybook/intro.md", "sidebars.js", "docs/conf.py"]) {
      expect(classify([file(path, { patch: "@@ -1,1 +1,1 @@\n-Old\n+New" })]).level, path).toBe("normal");
      expect(securityTierOf({ paths: [path], complete: true }).level, path).toBe("normal");
    }
    // A page under docs/ (what a docs site builds; front matter or macros may run) is light only when the diff tier read it as plain prose; README, CHANGELOG and CONTRIBUTING are not site pages.
    expect(securityTierOf({ paths: ["docs/guide.md"], complete: true })).toMatchObject({ level: "normal" });
    expect(securityTierOf({ paths: ["docs/guide.md"], complete: true, tier: { level: "small", source: "estimate", reasons: [] } })).toMatchObject({ level: "normal" });
    expect(securityTierOf({ paths: ["docs/guide.md"], complete: true, tier: { level: "small", source: "diff", reasons: [] } })).toMatchObject({ level: "light" });
    expect(securityTierOf({ paths: ["docs/guide.md"], complete: true, tier: { level: "standard", source: "diff", reasons: [{ code: "docs_site_build" }] } })).toMatchObject({ level: "normal" });
    expect(securityTierOf({ paths: ["README.md", "CHANGELOG.md"], complete: true })).toMatchObject({ level: "light" });
  });

  it("the sentence the task shows says the tier and why", () => {
    expect(securityScopeSentence(classify([file("README.md", { patch: "@@ -1,1 +1,1 @@\n-Old\n+New" })]))).toBe("Light security check: docs-only change");
    expect(securityScopeSentence(classify([file("package.json")]))).toBe("Full security review: a dependency manifest or lock file (package.json)");
  });
});

describe("the record on the task", () => {
  const found = securityTierOf({ paths: ["README.md"], complete: true });
  const digest = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]).digest;

  it("is written into the flow, reads back through the schema, and is only read for the candidate it was decided for", () => {
    const flow = recordSecurityReview(undefined, securityRecordOf(found, digest));
    expect(WorkflowFlowSchema.safeParse(flow).success).toBe(true);
    expect(securityRecordFor(flow, digest)).toMatchObject({ level: "light", reason: "docs-only change", candidateDigest: digest });
    expect(securityRecordFor(flow, "f".repeat(64))).toBeUndefined();
    expect(securityRecordFor(undefined, digest)).toBeUndefined();
  });

  it("a review context may carry only the tier", () => {
    expect(WorkflowReviewContextSchema.safeParse({ securityTier: { level: "light", reason: "docs-only change" } }).success).toBe(true);
    expect(WorkflowReviewContextSchema.safeParse({ securityTier: { level: "heavy", reason: "x" } }).success).toBe(false);
    expect(WorkflowReviewContextSchema.safeParse({}).success).toBe(false);
  });
});

describe("the review step", () => {
  const sha = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");
  const diffOf = (path: string, lines: string[]): string => ["## demo", "### status", "### diff", `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1,5 +1,5 @@", ...lines, ""].join("\n");

  /** A review step starting over a saved worker diff; returns the payload it sent and the task after. */
  async function startedOver(body: string | undefined) {
    const w = await reviewWorld({ mode: "off" });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", plain(workflowAt({}))), change.set("requestText", "Update the docs")] });
    if (body !== undefined) {
      const bytes = new TextEncoder().encode(body);
      const blobs: Pick<ObjectStorage, "get"> = { async get(key, maxBytes) { return key === "diff-object" && bytes.byteLength <= maxBytes ? bytes : undefined; } };
      w.h.deps.artifacts = blobs;
      await w.h.store.put({ item: { ...operationKey(w.h.deps.companyId, WORKSPACE_ID, "op-1"), entityType: "OPERATION", id: "op-1", workspaceId: WORKSPACE_ID, kind: "task", workflowMode: "IMPLEMENT", status: "SUCCEEDED", createdAt: "2026-12-06T09:00:00.000Z", companyId: w.h.deps.companyId, dispatch: { kind: "task", payload: {} } } });
      await w.h.store.put({ item: { ...artifactRowKey(workspaceKey(w.h.deps.companyId, WORKSPACE_ID), "op-1", WORKSPACE_DIFF_ARTIFACT), entityType: "ARTIFACT", id: "art-1", workspaceId: WORKSPACE_ID, operationId: "op-1", name: WORKSPACE_DIFF_ARTIFACT, objectKey: "diff-object", sha256: sha(bytes), byteLength: bytes.byteLength, createdAt: AT } });
    }
    const { operation } = await startReviewStep(w.h);
    return { payload: operation!.dispatch.payload as Record<string, unknown>, task: (await readTask(w.h.deps, TASK_ID))! };
  }

  it("a README-only diff starts the security review as a light check, recorded on the task and shown by the task view", async () => {
    const { payload, task } = await startedOver(diffOf("README.md", ["-Old title", "+New title"]));
    expect((payload["workflowReviewContext"] as { securityTier?: unknown }).securityTier).toEqual({ level: "light", reason: "docs-only change" });
    expect(task.workflow!.flow?.securityReview).toMatchObject({ level: "light", code: "docs_only", reason: "docs-only change" });
    const view = checksViewOf({ taskId: "t1", workflow: task.workflow, plan: undefined, pack: undefined, links: undefined, codeDetails: true, evidenceLinks: true });
    expect(view.reviews.find((row) => row.role === "security")?.scope).toEqual({ level: "light", text: "Light security check: docs-only change" });
    expect(view.reviews.find((row) => row.role === "code")?.scope).toBeUndefined();
  });

  it("a diff that touches auth starts the full review", async () => {
    const { payload, task } = await startedOver(diffOf("src/auth/login.ts", ["-a", "+b"]));
    expect((payload["workflowReviewContext"] as { securityTier?: { level: string } }).securityTier?.level).toBe("full");
    expect(task.workflow!.flow?.securityReview).toMatchObject({ level: "full", code: "sensitive_area" });
  });

  it("a diff that cannot be read is the full review, never light", async () => {
    const { payload } = await startedOver("not a diff");
    expect((payload["workflowReviewContext"] as { securityTier?: { level: string } }).securityTier?.level).not.toBe("light");
  });

  it("with no diff reader wired the review starts as it did before the tiers: no tier is sent or recorded", async () => {
    const { payload, task } = await startedOver(undefined);
    expect((payload["workflowReviewContext"] as { securityTier?: unknown }).securityTier).toBeUndefined();
    expect(task.workflow!.flow?.securityReview).toBeUndefined();
  });
});
