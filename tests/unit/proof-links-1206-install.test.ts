// Beta 2026-12-06: the PR's Test setup line said "Rovara could not read the repository just now" on every task. The cause: a task's preparation (and its repository read for the detected install) runs on the dispatcher, whose code host
// refuses every call (it holds no GitHub App), so the live read can never succeed there; the install ran only from an older read, and a repository nobody had scanned before got no install at all. The broker, which holds the code host,
// now reads each repository with no saved setup when the task STARTS (`readRepositoriesAtStart`); the dispatcher uses that read behind the checkout's own lockfile guard and says so in its own words. A host that WAS asked and failed
// is logged with its class and code.
import { describe, expect, it } from "vitest";
import { agentXError, formatCommandLine } from "@agentx/contracts";
import type { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { DETECTED_INSTALL_WORDS, ENABLE_PACKAGE_MANAGER_SHOWN, warmInstallScans } from "../../packages/broker/src/core/environment/detected-install.js";
import { prepareLinesOf } from "../../packages/broker/src/core/prepare/outcome.js";
import { HOST_URL, PNPM_STEPS, hostedWorld, refusing } from "../support/hosted-prepare-world.js";

describe("the repository read of a task's preparation (the dispatcher refuses the code host)", () => {
  it("a repository nobody scanned before: the broker reads it at the start, so the dispatcher installs from that read behind the checkout's guard and says where the install is from", async () => {
    const w = await hostedWorld();
    w.wireStartRead();
    const started = await w.start();
    // The preparation is sent from the dispatcher, which holds no code host.
    w.useHost(refusing(w.host));
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    const sent = await w.prepareJob(started.task.workspaceId);
    const steps = (sent.job?.payload?.project?.setup ?? []).map((step) => formatCommandLine(step as never));
    expect(steps[0]).toMatch(/^: Rovara checks the lockfiles are the ones of its last read;/u);
    expect(steps.slice(1)).toEqual(PNPM_STEPS);
    const task = await w.finish(started.task.taskId, sent);
    const said = prepareLinesOf(task).join("\n");
    expect(said).toContain(`detected its install from the repository's files and ran: ${ENABLE_PACKAGE_MANAGER_SHOWN}; pnpm install --frozen-lockfile`);
    expect(said).toContain("from Rovara's last read of the repository (");
    expect(said).toContain("it runs only if the checkout's lockfiles and manifests are the same as at that read");
    expect(said).not.toContain("could not read the repository just now");
    // The dispatcher's refusal is logged as what it is.
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "detected_install.head_unavailable", repository: "demo", errorClass: "AgentXError", errorCode: "RUNTIME_UNAVAILABLE", notReachedHere: true }));
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "detected_install.warm_scan", repository: "demo", state: "read" }));
  });

  it("without the start's read (the shape before this change), a never-scanned repository installs nothing and the row says it had not been read, never 'could not read just now'", async () => {
    const w = await hostedWorld();
    const started = await w.start();
    w.useHost(refusing(w.host));
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    const sent = await w.prepareJob(started.task.workspaceId);
    expect(sent.job?.payload?.project?.setup ?? []).toEqual([]);
    const said = prepareLinesOf(await w.finish(started.task.taskId, sent)).join("\n");
    expect(said).toContain(DETECTED_INSTALL_WORDS.notReadYet);
    expect(said).not.toContain("could not read the repository just now");
  });

  it("a host that WAS asked and failed is logged with its class and code, and keeps the words 'could not read just now'", async () => {
    const w = await hostedWorld();
    w.wireStartRead();
    const first = await w.start();
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    await w.prepareJob(first.task.workspaceId);
    const second = await w.start();
    const down = Object.assign(Object.create(w.host) as FakeCodeHost, { baseBranchHead: async () => { throw agentXError("RUNTIME_UNAVAILABLE", "GitHub branch lookup failed with HTTP 403"); } });
    w.useHost(down);
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    const sent = await w.prepareJob(second.task.workspaceId);
    const said = prepareLinesOf(await w.finish(second.task.taskId, sent)).join("\n");
    expect(said).toContain("Rovara could not read the repository just now, so this is from its last good read (");
    const failures = w.logs.filter((entry) => entry["event"] === "detected_install.head_unavailable");
    expect(failures.length).toBeGreaterThan(0);
    for (const entry of failures) {
      expect(entry).toMatchObject({ repository: "demo", errorClass: "AgentXError", errorCode: "RUNTIME_UNAVAILABLE" });
      expect(entry).not.toHaveProperty("notReachedHere");
      // Never the message (it can name a repository).
      expect(JSON.stringify(entry)).not.toContain("HTTP 403");
    }
  });

  it("the start never waits on or fails for its read: a hook that throws, or a repository whose code host is not connected, still starts the task", async () => {
    const w = await hostedWorld();
    w.h.deps.readRepositoriesAtStart = async () => { throw new Error("boom"); };
    const started = await w.start();
    expect(started.task.taskId).toBeDefined();
    const none = createAdapterRegistry();
    await expect(warmInstallScans({ store: w.h.store, companyId: w.h.deps.companyId, codeHosts: none, log: (entry) => w.logs.push(entry) }, "payments", { repositories: [{ name: "demo", url: HOST_URL, host: { kind: "fake" } }] }, { pins: [{ repo: "demo", state: "not_set_up" }] })).resolves.toBeUndefined();
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "detected_install.warm_scan_failed", repository: "demo" }));
  });
});
