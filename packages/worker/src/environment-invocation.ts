import type { ModelProxyOptions } from "@agentx/model-runtime";
// The setup run as the worker receives it (sh-setup-wire, SH14): builds the real ports of the Get ready session from the task invocation's dependencies and returns the task's result. `run-task.ts` calls it from one
// early hunk; the Get ready run itself is in `environment-run.ts`.
import { SETUP_RUN_REFUSED_MESSAGES, agentXError } from "@agentx/contracts";
import type { WorkerInvocation } from "@agentx/contracts";
import { EventBatcher, type EventBatchSink } from "./events.js";
import { createWorkspacePiSession, type PiSessionAdapter, type WorkspaceModelConfiguration } from "./pi-session.js";
import type { PreparationManifest } from "./prepare.js";
import { WorkerOperationCancelledError, type WorkerCancellationController } from "./cancel.js";
import type { SetupRunResult } from "./environment-manifest.js";
import { ENVIRONMENT_RUN_LIMITS, runEnvironmentSession, scanClone } from "./environment-run.js";
import { appStartOfClone } from "./environment-run-app.js";
import { findPromptLocations } from "./environment-run-locations.js";
import { cloneAtCommit, makeTrustedRoot, restoreTracked, trustGit, trustPackageCache, removeFolder } from "./environment-run-git.js";
import { SESSION_BUDGET_CENTS } from "@preplabsai/rovara-code-api";
import { createSetupSandbox } from "./sandbox-shell.js";
import { assertSetupIsolation } from "./environment-isolation.js";
import { setupWorkspaceKey, startRunNetwork } from "./setup-network.js";
import { TASK_SANDBOX_IMAGE_ENVIRONMENT, gatewayEgressFor, sandboxNetworkFromEnvironment, taskShellSelection, type TaskShellSelection } from "./task-sandbox.js";
import { planGetReadyFill } from "./dependency-cache-fill.js";
import type { PackageCacheCallback } from "./dependency-cache-remote.js";
import type { RunNetwork } from "./setup-network.js";
import { modelSpendIsMetered, invocationModelPrice } from "./model-price.js";
import { createDockerCli, type DockerCli } from "./docker-cli.js";
import { createEnvironmentTestServices, readServicesPlan } from "./environment-run-services-port.js";
import { setupRepositoriesOf } from "./environment-manifest.js";

export interface SetupInvocationDependencies {
  rootPath: string;
  model: WorkspaceModelConfiguration;
  piAdapter?: PiSessionAdapter | undefined;
  /** The proxy used by the selected adapter, supplied only by worker session resolution. */
  meteredProxy?: ModelProxyOptions | undefined;
  eventSink: EventBatchSink;
  cancellationController?: WorkerCancellationController | undefined;
  /** The broker's setup callback, with this invocation's own capability (callback-client.ts). Without it the worker cannot run a setup run. */
  setupAgent?: ((body: unknown) => Promise<unknown>) | undefined;
  docker?: DockerCli | undefined;
  taskShell?: TaskShellSelection | undefined;
  environment?: NodeJS.ProcessEnv | undefined;
  /** PC2: the operation's `package-cache` callback; Get ready saves the project's shareable dependency entries with it (dependency-cache-fill.ts). Absent: nothing is saved. */
  packageCache?: PackageCacheCallback | undefined;
}

/**
 * F5: a run that was stopped (the cancel aborted it) has finished and holds its partial proposal. It ends as cancelled and carries that report, because the cancel has already made this operation's journal
 * CANCELLED (a success could not be recorded). Undefined for a run nobody cancelled.
 */
export function cancelledWithReport(controller: WorkerCancellationController | undefined, operationId: string, result: SetupRunResult): WorkerOperationCancelledError | undefined {
  return controller?.isCancelled(operationId) === true ? new WorkerOperationCancelledError(operationId, result) : undefined;
}

/**
 * The shared sandbox network a setup run joins, or undefined when it gets a run network of its own (an EC2 worker without the gateway). A gateway-mode worker (L4-NETG) always returns its internal network, or refuses
 * (RUNTIME_UNAVAILABLE) when the network or name server is missing: a setup run never falls back to a bridge with a way out. A laptop returns the network `rovara up` named.
 */
export function setupSharedNetwork(environment: NodeJS.ProcessEnv): string | undefined {
  const gateway = gatewayEgressFor(environment);
  if (gateway !== undefined) return gateway.network;
  return environment["AGENTX_RUNTIME"] === "ec2" ? undefined : sandboxNetworkFromEnvironment(environment);
}

/** The run's network on a laptop (or a gateway-mode worker): the machine's own sandbox network, which the run neither makes nor removes. It reports no blocked website (nothing watches DNS there). */
export function sharedRunNetwork(name: string): RunNetwork {
  return { name, subnet: "", gateway: "", helperName: "", helperIp: "", sandboxIp: "", readBlocked: async () => [], stop: async () => undefined };
}

/** The result a setup run reports (read again by the broker: the proposal by `sanitizeSetupProposal`, the summary by its schema). */
export interface SetupInvocationResult extends SetupRunResult { conversationId: string; reopened: false }

/** What a worker answers an operation of the removed setup agent (it carries no `environmentRun`). */
export const SETUP_RUN_NO_LONGER_SERVED = "this setup run is no longer served; start Get ready instead";

export async function runSetupAgentInvocation(
  invocation: Extract<WorkerInvocation, { kind: "task" }>,
  dependencies: SetupInvocationDependencies,
  manifest: Pick<PreparationManifest, "repositories" | "meta" | "privateInstall" | "registryCheck">,
  canonicalRoot: string,
): Promise<SetupInvocationResult> {
  const setup = invocation.payload.setupAgent;
  if (setup === undefined) throw agentXError("CONFIG_INVALID", "a setup run carries its limits");
  if (dependencies.setupAgent === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "the worker cannot reach the control plane's setup callback");
  if (dependencies.taskShell?.kind === "local") throw agentXError("RUNTIME_UNAVAILABLE", "a setup run runs only in the setup sandbox, never in the local shell");
  const environment = dependencies.environment ?? process.env;
  // A worker whose launcher had to withdraw the setup run's firewall rules refuses here, before any network, helper or sandbox exists.
  assertSetupIsolation(environment);
  const image = environment[TASK_SANDBOX_IMAGE_ENVIRONMENT];
  if (image === undefined || image === "") throw agentXError("RUNTIME_UNAVAILABLE", SETUP_RUN_REFUSED_MESSAGES.noSandboxImage);
  // The removed setup agent's own run is gone: only the Get ready session runs here. An operation without `environmentRun` is an old one the broker no longer starts.
  if (setup.environmentRun === undefined) throw agentXError("RUNTIME_UNAVAILABLE", SETUP_RUN_NO_LONGER_SERVED);
  return runEnvironmentInvocation(invocation, dependencies, manifest, canonicalRoot, setup.environmentRun, setup.commits, environment, image);
}

/**
 * The Get ready session (SESSION-1). The AI is optional here: a company with no model proxy or no price still gets every repository that needs none of it; a repository that needs the AI then ends `needs_you`.
 * No credential is given to any container of the run.
 */
export async function runEnvironmentInvocation(
  invocation: Extract<WorkerInvocation, { kind: "task" }>, dependencies: SetupInvocationDependencies, manifest: Pick<PreparationManifest, "repositories" | "meta" | "privateInstall" | "registryCheck">, canonicalRoot: string,
  environmentRun: NonNullable<NonNullable<Extract<WorkerInvocation, { kind: "task" }>["payload"]["setupAgent"]>["environmentRun"]>, commits: NonNullable<Extract<WorkerInvocation, { kind: "task" }>["payload"]["setupAgent"]>["commits"],
  environment: NodeJS.ProcessEnv, image: string,
): Promise<SetupInvocationResult> {
  const setup = invocation.payload.setupAgent!;
  const docker = dependencies.docker ?? createDockerCli();
  const sharedNetwork = setupSharedNetwork(environment);
  const events = new EventBatcher(dependencies.eventSink);
  const conversationId = invocation.payload.conversationId;
  const metered = modelSpendIsMetered(environment, invocation.payload, dependencies);
  const price = metered && environmentRun.ai !== "off" ? await invocationModelPrice(dependencies.model, invocation.payload.modelRoute, dependencies.meteredProxy).catch(() => undefined) : undefined;
  // GET READY LOCAL AWS: the plan is read again strictly; one that does not read is none, and the run is a run without it.
  const testServices = readServicesPlan(environmentRun.testServices);
  const { testServices: _wire, ...environmentRunPlain } = environmentRun;
  void _wire;
  // PC2: the package cache's clean checkouts are made NOW, before any command of the session runs; the entries are made and saved while it runs, and waited for after it (dependency-cache-fill.ts). Never fails the run.
  const fillStop = new AbortController();
  const fill = await planGetReadyFill({ shell: dependencies.taskShell ?? taskShellSelection(environment), rootPath: canonicalRoot, taskId: invocation.operationId, packageCache: dependencies.packageCache, signal: fillStop.signal,
    repositories: manifest.repositories.map((entry) => ({ path: entry.path, commit: entry.checkedOut?.headSha ?? entry.resolvedCommit })),
    log: (message) => { console.log(JSON.stringify({ component: "worker", event: "package_cache", message })); }, progress: (message) => { void events.append("progress", { message }).catch(() => undefined); } }).catch(() => undefined);
  const filling = fill?.run().catch(() => undefined);
  try {
    const result = await runEnvironmentSession({
      rootPath: canonicalRoot, operationId: invocation.operationId, limits: ENVIRONMENT_RUN_LIMITS(Math.min(setup.limits.budgetCents, SESSION_BUDGET_CENTS.run)), price, repositories: manifest.repositories, commits,
      environmentRun: testServices === undefined ? environmentRunPlain : { ...environmentRunPlain, testServices }, image, cacheRetention: dependencies.model.cacheRetention, privateInstall: manifest.privateInstall, registryCheck: manifest.registryCheck,
      ports: {
        startNetwork: async () => (sharedNetwork !== undefined ? sharedRunNetwork(sharedNetwork) : startRunNetwork(docker, { taskId: invocation.operationId, image, workspace: await setupWorkspaceKey(canonicalRoot) })),
        createSandbox: (network, spec) => (sharedNetwork !== undefined
          ? createSetupSandbox({ rootPath: spec.rootPath, taskId: spec.id, docker, image, environment })
          : createSetupSandbox({ rootPath: spec.rootPath, taskId: spec.id, docker, image, environment, dns: [network.helperIp], network: { name: network.name, ip: network.sandboxIp } })),
        ...(price === undefined ? {} : { openSession: (parts) => createWorkspacePiSession({ rootPath: dependencies.rootPath, model: dependencies.model, conversationId, onDiagnostic: () => undefined, extensionFactories: [], ...parts }, dependencies.piAdapter) }),
        callback: dependencies.setupAgent!,
        // GET READY LOCAL AWS: only a run that carries a services plan (the broker sends one only to a worker that lists the feature) can start any; every other run has no port and runs as it always did.
        ...(testServices === undefined ? {} : { testServices: createEnvironmentTestServices({ operationId: invocation.operationId, rootPath: canonicalRoot, repositoryPaths: setupRepositoriesOf(canonicalRoot, manifest.repositories).map((repository) => repository.directory) }) }),
        locations: (repositories) => findPromptLocations(canonicalRoot, repositories), scanRepo: scanClone, appStart: appStartOfClone, copyRepo: cloneAtCommit, restore: restoreTracked, trustedCopy: trustedCopies(),
        progress: async (message) => { await events.append("progress", { message }); },
        reportUsage: async (payload) => { await events.append("usage", payload, { urgent: true }); },
        register: (control) => dependencies.cancellationController?.register(invocation.operationId, { abort: () => control.abort(), steer: (text: string) => control.steer(text), streaming: () => control.streaming() }) ?? (() => undefined),
      },
    });
    if (dependencies.cancellationController?.isCancelled(invocation.operationId) === true) { fillStop.abort(); await filling; await events.flush(); throw new WorkerOperationCancelledError(invocation.operationId, result); }
    await filling;
    await events.append("result", { status: "SUCCEEDED", conversationId, workflowMode: "SETUP_AGENT" });
    await events.flush();
    return { conversationId, reopened: false, ...result } as unknown as SetupInvocationResult;
  } finally {
    fillStop.abort();
    await filling;
    await fill?.dispose();
  }
}

/** The trusted copies of the repositories' `.git` (one worker-scratch folder, made on first use, removed at the end). */
function trustedCopies() {
  let root: string | undefined;
  return {
    async make(directory: string, name: string): Promise<string> { root ??= await makeTrustedRoot(); return trustGit(directory, root, name); },
    async cache(workspaceRoot: string): Promise<string | undefined> { root ??= await makeTrustedRoot(); return trustPackageCache(workspaceRoot, root); },
    async dispose(): Promise<void> { if (root !== undefined) await removeFolder(root); },
  };
}
