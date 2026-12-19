// R3R: the program of one signed-in step (`signed-in-step.ts`), run in a container of the executor image that shares the task sandbox's network namespace and nothing else. The plan is the one argument; the role's account (and a
// minted cookie) is the one environment variable, read once and removed at once. The output is the step's lines; anything wrong is one fixed sentence on stderr and exit code 2. The browser is the executor's own, over a pipe (no
// debugging port: the sandbox's own app and tests share this loopback), with its own sandbox on under the pinned seccomp profile.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeSignedInStepPlan, decodeSignedInStepSecret, runSignedInStep, SIGNED_IN_STEP_SECRET_ENV } from "./signed-in-step.js";

async function main(): Promise<void> {
  const plan = decodeSignedInStepPlan(process.argv[2]);
  const raw = process.env[SIGNED_IN_STEP_SECRET_ENV];
  // Read once, removed at once: nothing started from here (Chromium has its own environment) can read it.
  delete process.env[SIGNED_IN_STEP_SECRET_ENV];
  const secret = decodeSignedInStepSecret(raw);
  if (plan === undefined || secret === undefined || process.argv.length !== 3) { process.stderr.write("signed-in step is not valid\n"); process.exit(2); }
  const { openPipeChromium, defaultWaitReady } = await import("./browser-evidence-entry.js");
  // BV6: the pinned axe-core for the measure checks read after the sign-in (a role locator and an axe rule need it).
  const { axeCoreSource } = await import("./browser-evidence-chromium.js");
  const timer = setTimeout(() => { process.stderr.write("signed-in step timed out\n"); process.exit(1); }, plan.runMs + 20_000);
  const chromium = await openPipeChromium();
  let code = 0;
  try {
    for (const line of await runSignedInStep(plan, secret, { browser: chromium.browser, waitReady: defaultWaitReady, axeSource: axeCoreSource })) process.stdout.write(`${JSON.stringify(line)}\n`);
  } catch {
    process.stderr.write("signed-in step failed\n");
    code = 1;
  } finally {
    clearTimeout(timer);
    await chromium.close();
  }
  process.exit(code);
}

// Runs only as the program itself, never when a test or the worker imports `runSignedInStep`.
const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && (() => { try { return realpathSync(process.argv[1]) === realpathSync(thisFile); } catch { return false; } })()) void main();
