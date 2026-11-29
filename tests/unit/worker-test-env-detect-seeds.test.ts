// TS-UX-1 item 7: a setup command that runs a package.json script whose program reads a database setting is routed like a seed. (The drafts these commands used to be shown in came from the worker's own
// language detectors, which are gone: the scan (packages/environment) replaced them, and the draft path has no sender on a hosted install.)
import { describe, expect, it } from "vitest";

describe("runsScriptOf", () => {
  it("reads the runners' own forms", async () => {
    const { runsScriptOf } = await import("../../packages/worker/src/env-detect/propose.js");
    const names = new Set(["plant"]);
    const cmd = (executable: string, args: string[]) => ({ executable, args });
    expect([cmd("npm", ["run", "plant"]), cmd("npm", ["run-script", "plant"]), cmd("yarn", ["plant"]), cmd("pnpm", ["run", "plant"]), cmd("bun", ["run", "plant"])].every((item) => runsScriptOf(item, names))).toBe(true);
    expect([cmd("npm", ["plant"]), cmd("bun", ["plant"]), cmd("node", ["plant"]), cmd("npm", ["run", "plants"])].some((item) => runsScriptOf(item, names))).toBe(false);
  });
});
