// GET READY LOCAL AWS, the real port (environment-run-services.ts has the rules): starts a repository's pinned services with the preparation's own pieces (`startPrepareTestServices`: the same start, the same sealed round and the
// same usage record a candidate check uses) on the repository's open setup sandbox, and runs its test command in a sealed round. Nothing here decides WHETHER to start: the run does, from the broker's plan.
import { z } from "zod";
import { TaskDependencyPlanSchema, agentXError, type ProjectCommand, type TaskDependencyPlan, type TestServicesUsageRecord } from "@agentx/contracts";
import type { AbortablePiSession } from "./cancel.js";
import type { CommandResult } from "./readiness.js";
import type { EnvironmentTestServicesPort, TestServicesStart } from "./environment-run-services.js";
import { startPrepareTestServices, type TestServicesConfig } from "./test-services-run.js";

export interface EnvironmentTestServicesInput {
  operationId: string;
  /** The canonical workspace root, and the repositories' folders (absolute): a dependency's init files may come only from under them. */
  rootPath: string;
  repositoryPaths: readonly string[];
  /** Test seams. */
  start?: typeof startPrepareTestServices;
  config?: TestServicesConfig | undefined;
}

/** The sentence a failed start gives: the services module's own fixed words, never a command's output. */
function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return message === "" ? "The test services could not be started" : message.replace(/^RUNTIME_UNAVAILABLE: /u, "");
}

/** The first words `sealedReadiness` gives a check it did not run because the round could not be opened (test-services-run.ts). */
const ROUND_NOT_OPENED = "Rovara did not run this check";

export function createEnvironmentTestServices(input: EnvironmentTestServicesInput): EnvironmentTestServicesPort {
  const start = input.start ?? startPrepareTestServices;
  return {
    async start(request): Promise<TestServicesStart> {
      let usage: TestServicesUsageRecord | undefined;
      let stop: (() => Promise<void>) | undefined;
      // The run's own Stop owns the operation's cancellation registration; this one only keeps the abort of the start and the rounds, which the run calls.
      const cancellation = { register: (_operationId: string, session?: AbortablePiSession) => { stop = session === undefined ? undefined : () => session.abort(); return () => { stop = undefined; }; } };
      let services: Awaited<ReturnType<typeof startPrepareTestServices>>;
      try {
        services = await start({
          options: { dependencies: request.dependencies, operationId: input.operationId, cancellation, onUsageRecord: (record) => { usage = record; }, ...(input.config === undefined ? {} : { config: input.config }) },
          sandbox: request.sandbox, devcontainer: false, operationId: `${input.operationId}-${request.repo}`, rootPath: input.rootPath, repositoryPaths: input.repositoryPaths,
        });
      } catch (error) {
        return { refused: { reason: reasonOf(error), usage } };
      }
      if (services === undefined) return { refused: { reason: "The test services could not be started" } };
      const sealed = services.sealedReadiness(() => Promise.reject(agentXError("CONFIG_INVALID", "a Get ready check runs only sealed")));
      let finished: Promise<TestServicesUsageRecord | undefined> | undefined;
      return {
        started: {
          async run(command: ProjectCommand) {
            const result: CommandResult = await sealed(command, 0, input.rootPath);
            // The sealed round could not be opened (the services could not be put back as seeded): that is Rovara's, never the repository's result.
            if (result.exitCode === -1 && result.stderr.startsWith(ROUND_NOT_OPENED)) throw agentXError("RUNTIME_UNAVAILABLE", "The test services could not be put back as they were seeded");
            const text = `${result.stdout}${result.stderr === "" ? "" : `\n${result.stderr}`}`;
            return { exitCode: result.exitCode, timedOut: result.timedOut === true, tail: text.slice(-4_000) };
          },
          finish: () => (finished ??= (async () => { await services.finish().catch(() => undefined); return usage; })()),
          abort: async () => { await stop?.().catch(() => undefined); },
        },
      };
    },
  };
}

const PlanSchema = z.array(z.object({ repo: z.string().min(1).max(200), dependencies: z.array(TaskDependencyPlanSchema).min(1) }).strict());

/**
 * The run's services plan as the worker reads it: strictly, with the plan's own schema (the wire only bounds its shape). A plan that does not read is NO plan: the run goes on exactly as a run without one.
 */
export function readServicesPlan(value: unknown): Array<{ repo: string; dependencies: TaskDependencyPlan[] }> | undefined {
  if (value === undefined) return undefined;
  const parsed = PlanSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
