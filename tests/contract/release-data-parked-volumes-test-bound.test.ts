// Owner 2026-12-23: the parked volumes test bound is OFF in beta's release data until parked volume resume is fixed (it was on for the beta test company, bound 2, from 2026-12-22). Neither environment carries it, and no parity allow-list row names it.
// The mechanism (infra/lib/parked-volumes-test-bound.ts, the broker's parsing) stays, with its own tests, so it can be switched back on for the re-proof.
import { describe, expect, it } from "vitest";
import { CONTROL_PLANE_RELEASE_CONTEXT, BETA_PARKED_VOLUMES_TEST_BOUND } from "../../scripts/release-data/control-plane.js";
import { checkParity, diffReleaseData, loadAllowList, parityOk, releaseDataFor, type AllowRow } from "../../scripts/release-data/parity.js";

const KEY = "controlPlane.context.agentxParkedVolumesTestBound";
const beta = releaseDataFor("beta");
const production = releaseDataFor("production");
const allow = loadAllowList();

describe("the parked volumes test bound in release data (off)", () => {
  it("neither beta's nor production's data carries it (as context, or as any key or value naming it)", () => {
    expect(Object.keys(CONTROL_PLANE_RELEASE_CONTEXT.beta)).not.toContain("agentxParkedVolumesTestBound");
    expect(Object.keys(CONTROL_PLANE_RELEASE_CONTEXT.production)).not.toContain("agentxParkedVolumesTestBound");
    for (const data of [beta, production]) {
      expect(Object.keys(data).filter((k) => /ParkedVolumes/iu.test(k))).toEqual([]);
      expect(Object.values(data).filter((v) => /org_88isms2r7kmihd3t3beq|^beta:org_/u.test(v))).toEqual([]);
    }
    expect(diffReleaseData(beta, production).map((d) => d.key)).not.toContain(KEY);
  });

  it("the allow-list has no row for it, and beta and production pass parity", () => {
    expect(allow.filter((r) => /ParkedVolumes/iu.test(r.key))).toEqual([]);
    expect(parityOk(checkParity(beta, production, allow))).toBe(true);
  });

  it("the value kept for switching it back on is the beta test company with bound 2", () => {
    expect(BETA_PARKED_VOLUMES_TEST_BOUND).toBe("beta:org_88isms2r7kmihd3t3beq:2");
  });

  it("switching it on in beta alone, without an allow-list row, fails parity; with production carrying it, no row can cover it", () => {
    const failuresOf = (b: Record<string, string>, p: Record<string, string>, rows: readonly AllowRow[] = allow) => checkParity(b, p, rows).failures.map((d) => d.key);
    expect(failuresOf({ ...beta, [KEY]: BETA_PARKED_VOLUMES_TEST_BOUND }, production)).toEqual([KEY]);
    expect(failuresOf(beta, { ...production, [KEY]: BETA_PARKED_VOLUMES_TEST_BOUND })).toEqual([KEY]);
  });
});
