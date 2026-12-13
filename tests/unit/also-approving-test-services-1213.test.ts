// The card's `test_services` group (AUTO-SERVICES, informational) is registered with the one also-approving builder list, and a reader who may not read source code never sees a folder or file name in it.
import { describe, expect, it } from "vitest";
import { alsoApprovingOf } from "../../packages/broker/src/core/task-view/also-approving.js";
import { groupWithoutPaths } from "../../packages/broker/src/core/task-view/plan-card.js";
import type { AutoRecord } from "../../packages/broker/src/core/test-env/auto-services.js";

const record = (over: Partial<AutoRecord> = {}): AutoRecord => ({ source: "profile", dependencies: [], notes: ["No service image fits the cache."], ...over });

describe("also approving: test services", () => {
  it("adds the test_services group after the setup changes, and nothing for a task with no record", () => {
    expect(alsoApprovingOf({ plan: {} })).toEqual([]);
    expect(alsoApprovingOf({ plan: {}, autoServices: undefined })).toEqual([]);
    const groups = alsoApprovingOf({ plan: { setupChanges: [{ id: "s1", kind: "variable", name: "API_KEY", reason: "Read at start." }] }, autoServices: record() });
    expect(groups.map((group) => group.kind)).toEqual(["setup_change", "test_services"]);
    expect(groups[1]!.lines).toEqual(["Left out: No service image fits the cache."]);
    expect(groups[1]!.after).toBe("Rovara starts these for the checks. Nothing to approve.");
  });
  it("names no folder or file to a reader who may not read source code", () => {
    const withMigration = alsoApprovingOf({ plan: {}, autoServices: record({ migrate: { cwd: "apps/api", line: "npx prisma migrate deploy", file: "apps/api/prisma/schema.prisma" } as never }) });
    expect(withMigration[0]!.lines.join(" ")).toContain("apps/api");
    const stripped = groupWithoutPaths(withMigration);
    expect(stripped[0]!.lines.join(" ")).not.toMatch(/apps\/api|schema\.prisma/u);
    expect(stripped[0]!.lines[0]).toBe("A database migration command runs before the checks, in a sealed round only.");
  });
});
