import { mkdtemp, rm } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import type { ChromiumSandboxVerdict } from "@agentx/contracts";
import { chromium } from "playwright-core";
import { attestNamespacesWithoutFilterCount, attestWhenSettled, SECCOMP_FILTERS_UNREPORTED, SMOKE_KERNEL_WITHOUT_FILTER_COUNT_FLAG } from "./chromium-sandbox.js";
import { launchLocalChromium } from "./local-browser.js";
import { axeCorePinProblem } from "./axe-pin.js";

// Proves the image's Chromium starts as the unprivileged user without any network, with its own sandbox on (the container must run under the pinned
// seccomp profile): the renderers must show their own seccomp filter and namespaces, then load a data URL, read it back, exit.
// The one exception, only when the caller passes the flag (the release's CodeBuild host, a kernel before Linux 5.9 without `Seccomp_filters`): the filter COUNT cannot be read there, so
// it is not, only the namespaces are judged (every renderer in its own PID and user namespace) and the output says no seccomp fact was verified. A kernel that reports the count is always judged in full. The worker judges the full
// facts on every browser run (executor/run.ts), whatever the release saw.
const allowKernelWithoutFilterCount = process.argv.includes(SMOKE_KERNEL_WITHOUT_FILTER_COUNT_FLAG);
const downloads = await mkdtemp(join(tmpdir(), "rovara-smoke-"));
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(new Error("chromium smoke check timed out")), 60_000);
let browser: Awaited<ReturnType<typeof launchLocalChromium>> | null = null;
try {
  browser = await launchLocalChromium({ downloadDir: downloads, signal: controller.signal });
  const sandbox = { cdpEndpoint: browser.cdpEndpoint, browserPid: browser.pid, signal: controller.signal };
  let verdict: ChromiumSandboxVerdict;
  let partial = false;
  try {
    ({ verdict } = await attestWhenSettled({ ...sandbox, runId: "00000000-0000-4000-8000-000000000000", groupId: "smoke" }, { settleMs: 5_000 }));
  } catch (error) {
    if (!allowKernelWithoutFilterCount || (error as { code?: string }).code !== SECCOMP_FILTERS_UNREPORTED) throw error;
    verdict = await attestNamespacesWithoutFilterCount(sandbox, { settleMs: 5_000 });
    partial = true;
  }
  if (!verdict.sandboxed) throw new Error(`chromium is not sandboxed: ${verdict.reason}`);
  const connected = await chromium.connectOverCDP(browser.cdpEndpoint);
  const context = await connected.newContext();
  const page = await context.newPage();
  await page.goto("data:text/html,<p data-testid=ok>ok</p>");
  const text = await page.getByTestId("ok").textContent();
  await connected.close();
  if (text !== "ok") throw new Error(`unexpected page text: ${String(text)}`);
  // BV: the measure checks need the pinned axe-core in the image (the measure label promises it).
  const axeProblem = await axeCorePinProblem();
  if (axeProblem !== undefined) throw new Error(`the measure checks' axe-core is not as pinned: ${axeProblem}`);
  process.stdout.write(partial
    ? `SANDBOX-ATTESTATION-PARTIAL: kernel ${release()} does not report Seccomp_filters (Linux 5.9 or newer does). Chromium started with its own sandbox under the pinned seccomp profile and every renderer is in its own PID and user namespace; NO seccomp fact was verified here (neither the filter count nor Chromium's own filter). The worker verifies the full facts on every browser run and refuses the run otherwise.
`
    : "chromium ok (sandboxed)\n");
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`chromium smoke failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await browser?.close().catch(() => undefined);
  // Cleanup never decides the smoke check: a directory that will not go away is a diagnostic, not a failed (or, worse, crashed) check.
  await rm(downloads, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch((error: unknown) => {
    process.stderr.write(`chromium smoke cleanup diagnostic: could not remove ${downloads}: ${error instanceof Error ? error.message : String(error)}\n`);
  });
}
