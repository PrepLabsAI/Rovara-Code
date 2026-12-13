// AUTOREQUALIFY: when the registered browser and API runtime has expired and the renewal is automatic, the planner's refusal also says when the automatic renewal last failed, so an administrator knows it tried.
import { describe, expect, it } from "vitest";
import { REQUALIFY_PROFILE_ID, requalifyLastFailureKey, requalifyLastSuccessKey } from "@agentx/contracts";
import { readAutomaticRenewalFailure } from "../../packages/broker/src/aws/e2e-runtime-readiness.js";
import { evaluateApplicationPlanApproval, runtimeExpiredReason } from "../../packages/broker/src/e2e/application-plan-approval.js";
import { NOW, binding, planFixture, webApiRow } from "../support/e2e-application-plan-fixtures.js";

const FAILED_AT = "2026-12-12T06:07:08.000Z";
const RUN = "0b6f2c3e-8f0e-4c55-9d2e-1a2b3c4d5e6f";
const failureRow = (at = FAILED_AT) => ({ ...requalifyLastFailureKey(REQUALIFY_PROFILE_ID), entityType: "RUNTIME_REQUALIFY_LAST_FAILURE", at, runId: RUN, reason: "qualification-failed" });
const successRow = (at: string) => ({ ...requalifyLastSuccessKey(REQUALIFY_PROFILE_ID), entityType: "RUNTIME_REQUALIFY_LAST_SUCCESS", at, runId: RUN });
const reader = (rows: Array<{ pk: string; sk: string } & Record<string, unknown>>, fail = false) => async (key: { pk: string; sk: string }): Promise<unknown> => {
  if (fail) throw new Error("throttled");
  return rows.find((row) => row.pk === key.pk && row.sk === key.sk) ?? null;
};

describe("the words", () => {
  const expiredAt = "2026-01-01T00:00:00.000Z";
  const evaluate = (over: Record<string, unknown>) => {
    const fx = planFixture({});
    return evaluateApplicationPlanApproval({ intent: fx.intent, taskId: "11111111-1111-4111-8111-111111111111", artifact: { id: "feature-plan", sha256: "1".repeat(64) }, snapshot: fx.snapshot, setupProposal: fx.setup.proposal,
      setupApproval: fx.setup.setupApproval, policy: fx.policy, registeredRuntimes: [], runtimeCatalogId: "catalog", runtimeBinding: binding, now: NOW,
      accounts: { entries: fx.registry, mode: "approve", pinned: [] }, expiredRuntimes: [{ kind: "web", profileId: webApiRow("web").profileId, expiresAt: expiredAt }], ...over } as never);
  };

  it("keep the runtime-expired words as they were when the renewal is not automatic or did not fail", () => {
    expect(runtimeExpiredReason("web", "linux-x64-web-api-v1", expiredAt, " so target t cannot run")).toBe(
      "runtime-expired: the web runtime of profile linux-x64-web-api-v1 expired at 2026-01-01T00:00:00.000Z, so target t cannot run; an administrator must qualify the runtime again");
    const result = evaluate({});
    expect(!result.ok && result.reason).toContain("runtime-expired");
    expect(!result.ok && result.reason).not.toContain("automatic renewal");
  });

  it("add 'the automatic renewal last failed at <time>' beside them when it did", () => {
    const result = evaluate({ renewalFailedAt: FAILED_AT });
    expect(result).toMatchObject({ ok: false, scope: "runtime" });
    const reason = !result.ok ? result.reason : "";
    expect(reason).toMatch(/^runtime-expired: /u);
    expect(reason).toContain(`the automatic renewal last failed at ${FAILED_AT}`);
    expect(reason).toContain("an administrator must qualify the runtime again");
    expect(runtimeExpiredReason("api", "p", expiredAt, " so x", FAILED_AT)).toContain(`; the automatic renewal last failed at ${FAILED_AT}; an administrator must qualify the runtime again`);
  });
});

describe("when the automatic renewal last failed (readAutomaticRenewalFailure)", () => {
  const profileId = REQUALIFY_PROFILE_ID;
  it("is the time of the failure row when no success is as new", async () => {
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([failureRow()]) })).toBe(FAILED_AT);
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([failureRow(), successRow("2026-12-01T06:00:00.000Z")]) })).toBe(FAILED_AT);
  });
  it("is nothing when a success came after it (or at the same time), when there is no failure row, or when the renewal never ran", async () => {
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([failureRow(), successRow("2026-12-12T07:00:00.000Z")]) })).toBeUndefined();
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([failureRow(), successRow(FAILED_AT)]) })).toBeUndefined();
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([successRow(FAILED_AT)]) })).toBeUndefined();
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([]) })).toBeUndefined();
  });
  it("only adds words: a row that does not parse, or a read that fails, is 'no failure known', never a refusal", async () => {
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([{ ...failureRow(), at: "yesterday" }]) })).toBeUndefined();
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([{ ...failureRow(), extra: "x" }]) })).toBeUndefined();
    expect(await readAutomaticRenewalFailure({ profileId, read: reader([failureRow()], true) })).toBeUndefined();
  });
});
