// A browser test must not pass vacuously. Where Chromium is installed the suite runs. Where it is not, the suite is skipped on a developer's machine, and FAILS on CI (`CI=true`), so that an integration run
// whose Chromium revision went missing cannot go green by running nothing.
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";

export const haveChromium = existsSync(chromium.executablePath());
const onCi = process.env["CI"] === "true";
/** For `describe.skipIf(...)`: true only on a machine that is not CI and has no Chromium. On CI the suite always runs, and fails without one. */
export const skipWithoutChromium = !haveChromium && !onCi;
/** Register once per file: on CI, a missing Chromium is one named failure, before any suite. */
export function chromiumMustBeInstalledOnCi(): void {
  if (onCi) it("has the Chromium revision installed (CI never skips browser tests)", () => { expect(haveChromium, "Chromium is missing: install it with `npx playwright-core install chromium`").toBe(true); });
}
