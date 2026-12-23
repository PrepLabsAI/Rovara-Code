// FX4 item 3, owner 2026-12-22: the parked volumes test bound is on BETA's release data only (the beta test company, bound 2), and its one parity allow-list row covers that key and nothing else.
import { describe, expect, it } from "vitest";
import { CONTROL_PLANE_RELEASE_CONTEXT, BETA_PARKED_VOLUMES_TEST_BOUND } from "../../scripts/release-data/control-plane.js";
import { checkParity, diffReleaseData, loadAllowList, parityOk, releaseDataFor, type AllowRow } from "../../scripts/release-data/parity.js";

const KEY = "controlPlane.context.agentxParkedVolumesTestBound";
const beta = releaseDataFor("beta");
const production = releaseDataFor("production");
const allow = loadAllowList();
const row = allow.find((r) => r.key === KEY)!;

describe("the parked volumes test bound in release data", () => {
  it("beta passes beta:<test company>:2, and production's data never carries it (as context, or as any key naming it)", () => {
    expect(BETA_PARKED_VOLUMES_TEST_BOUND).toBe("beta:org_88isms2r7kmihd3t3beq:2");
    expect(CONTROL_PLANE_RELEASE_CONTEXT.beta["agentxParkedVolumesTestBound"]).toBe(BETA_PARKED_VOLUMES_TEST_BOUND);
    expect(Object.keys(CONTROL_PLANE_RELEASE_CONTEXT.production)).not.toContain("agentxParkedVolumesTestBound");
    expect(Object.keys(production).filter((k) => /ParkedVolumes/iu.test(k))).toEqual([]);
    expect(Object.values(production).filter((v) => /org_88isms2r7kmihd3t3beq|^beta:org_/u.test(v))).toEqual([]);
    expect(beta[KEY]).toBe(BETA_PARKED_VOLUMES_TEST_BOUND);
  });

  it("the one allow-list row names exactly this key, with beta's value and production unset", () => {
    expect(allow.filter((r) => r.key === KEY)).toHaveLength(1);
    expect(row).toMatchObject({ key: KEY, beta: BETA_PARKED_VOLUMES_TEST_BOUND, production: "(not set)" });
    expect(allow.filter((r) => /ParkedVolumes/iu.test(r.key))).toHaveLength(1);
    expect(parityOk(checkParity(beta, production, allow))).toBe(true);
  });

  it("the row covers no other key: a different value, a production value, or any other key beta alone carries still fails", () => {
    const failuresOf = (b: Record<string, string>, p: Record<string, string>) => checkParity(b, p, allow).failures.map((d) => d.key);
    // A different bound or company on beta is not the value the row allows.
    expect(failuresOf({ ...beta, [KEY]: "beta:org_88isms2r7kmihd3t3beq:3" }, production)).toEqual([KEY]);
    expect(failuresOf({ ...beta, [KEY]: "beta:org_aaaaaaaaaaaaaaaaaaaa:2" }, production)).toEqual([KEY]);
    // Production carrying it is never allowed: with another value the row (production pinned to unset) does not cover it, and with the same value the difference is gone, so the row is stale and the check fails.
    expect(failuresOf(beta, { ...production, [KEY]: "beta:org_88isms2r7kmihd3t3beq:3" })).toEqual([KEY]);
    const same = checkParity(beta, { ...production, [KEY]: BETA_PARKED_VOLUMES_TEST_BOUND }, allow);
    expect(same.staleAllowRows).toEqual([KEY]);
    expect(parityOk(same)).toBe(false);
    // Another beta-only key is not covered by this row, whatever its value.
    for (const other of ["controlPlane.context.agentxSomethingElse", "controlPlane.context.agentxParkedVolumesTestBoundX", "controlPlane.parameter.ParkedVolumesTestBound"]) {
      expect(failuresOf({ ...beta, [other]: BETA_PARKED_VOLUMES_TEST_BOUND }, production), other).toEqual([other]);
    }
    // The row matches its key only: moved to another key it no longer allows the difference.
    const moved: AllowRow[] = allow.map((r) => (r.key === KEY ? { ...r, key: "controlPlane.context.agentxOther" } : r));
    expect(checkParity(beta, production, moved).failures.map((d) => d.key)).toEqual([KEY]);
  });

  it("without the setting on beta the row is stale and fails (the list only shrinks)", () => {
    const without = Object.fromEntries(Object.entries(beta).filter(([k]) => k !== KEY));
    expect(checkParity(without, production, allow).staleAllowRows).toEqual([KEY]);
    expect(diffReleaseData(beta, production).map((d) => d.key)).toContain(KEY);
  });
});
