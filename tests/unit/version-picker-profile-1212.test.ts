// PR-5: the versions a run used travel in the Get ready row to the profile, which shows them instead of the files' words.
import type { CapabilityEvidence } from "@agentx/contracts";
import { boundedReader, scanRepository } from "@agentx/environment";
import { describe, expect, it } from "vitest";
import { unitRunOfRow, type ProfileRow } from "../../packages/broker/src/core/environment/profile-run.js";
import { RepoResultBodySchema } from "../../packages/broker/src/core/environment/session.js";
import { profileProject } from "../../packages/environment/src/index.js";
import { COMMIT_API, report } from "../support/environment-session-world.js";

const evidence: CapabilityEvidence = { runId: "t1", commit: "a".repeat(40), at: "2026-12-12T10:00:00Z", logLink: "/x" };
const row: ProfileRow = { repo: "svc", commit: "a".repeat(40), outcome: "ok", verified: true, asks: [], checks: [{ id: "unit", text: "npm test", kind: "test", result: { status: "passed", seconds: 5 } }], toolchain: { node: "24" } };

describe("toolchainUsed", () => {
  it("the row's toolchain becomes the run's toolchainUsed, and a row without one adds nothing", () => {
    expect(unitRunOfRow(row, evidence, "t").toolchainUsed).toEqual({ node: "24" });
    const { toolchain: _toolchain, ...plain } = row;
    void _toolchain;
    expect(unitRunOfRow(plain, evidence, "t").toolchainUsed).toBeUndefined();
  });

  it("the profile shows the version the run used, over the files' words", async () => {
    const files = { "package.json": JSON.stringify({ scripts: { test: "vitest run" }, engines: { node: ">=20" } }), "package-lock.json": "{}", ".nvmrc": "20.1.0\n" };
    const reader = boundedReader(Object.keys(files), (path) => Promise.resolve((files as Record<string, string>)[path])).reader;
    const scan = await scanRepository(reader, { repo: "svc", commit: "a".repeat(40) });
    const profile = await profileProject({ projectId: "p", reader, scan, runs: { ".": unitRunOfRow(row, evidence, "2026-12-12T10:00:00Z") }, context: { secretsStored: new Set() }, now: "2026-12-12T10:00:00Z", only: ["."] });
    expect(profile.units[0]!.build?.value?.toolchain["node"]).toBe("24");
  });

  it("the broker reads the worker's toolchain strictly: short tool names, plain values, at most 8", () => {
    const ok = (toolchain: unknown) => RepoResultBodySchema.safeParse(report("api", COMMIT_API, { toolchain })).success;
    expect(ok({ node: "24", java: "17" })).toBe(true);
    expect(ok({ java: "needs 6" })).toBe(true);
    expect(ok({ java: "21 instead of 17", python: "3.10 via uv; python3 is 3.11" })).toBe(true);
    expect(ok({ "Bad Name": "1" })).toBe(false);
    expect(ok({ node: "24; rm -rf /\n" })).toBe(false);
    expect(ok({ node: "x".repeat(80) })).toBe(false);
    expect(ok(Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`t${String(index)}`, "1"])))).toBe(false);
    expect(ok("node 24")).toBe(false);
  });
});
