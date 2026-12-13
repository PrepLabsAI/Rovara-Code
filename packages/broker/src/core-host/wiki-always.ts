// The wiki's ALWAYS-ON work on the hosted core (batch WIKI-CODE; owner decision 2026-12-13): two things that must not wait for a person or sit behind the nightly upkeep's locks.
//   1. THE FREE FRESHNESS CHECK (core/wiki/drift.ts): for every project that has a wiki, when the default branch moved: pages whose cited lines still hold are re-pinned, failed claims are marked `changed`. No model, no cost, no
//      consent. It is the "poll" (at most once an hour per project, on the pass below): the code host's own head is read, and only a moved head does any further work.
//   2. THE AUTOMATIC BUILD (core/wiki-build/auto.ts): a project with no wiki, or a new repository, starts the full build through the unattended door; when a lock is closed the reason is written.
// Both run in the pass of the always-wired `notify-deliver` job (every 5 minutes), AFTER the notices, with what is left of the pass (like the decisions reconcile): no schedule of its own, and neither this company's notices nor the next
// companies' in the same run are starved by it. A failure is logged and never fails the notices.
import { type CodeHost, type DocumentStore, type HostScope, type OrgId, type PluginKind } from "@agentx/contracts";
import { projectCitationReader } from "../core/wiki-build/wiring.js";
import { runWikiAuto, type WikiAutoDeps } from "../core/wiki-build/auto.js";
import { readWikiDriftState, runWikiDrift, type WikiDriftDeps } from "../core/wiki/drift.js";
import { createWikiStore } from "../core/wiki/store.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import type { CoreService, CoreServiceName } from "./core-runtime.js";
import { companyProjects } from "./lessons.js";

export const WIKI_ALWAYS_MIN_MS = 5_000;
export const WIKI_ALWAYS_MAX_MS = 10_000;
/** The free check looks at a project at most this often. */
export const WIKI_DRIFT_EVERY_MS = 60 * 60_000;

type HostFor = (record: { host?: { kind: PluginKind } | undefined }) => Pick<CodeHost, "baseBranchHead" | "fileAtRevision"> & Partial<Pick<CodeHost, "compareChanges" | "pathKind">>;

/** The free check's seams for one company, from its task flow's project source and its code hosts. */
export function hostedWikiDriftDeps(input: { flow: Pick<TaskFlowDeps, "store" | "projects">; companyId: OrgId; now: () => number; hostFor: HostFor }): WikiDriftDeps {
  const { flow, companyId } = input;
  const scope: HostScope = { orgId: companyId };
  const repositoriesOf = async (project: string) => (await flow.projects.latest(project))?.definition.repositories ?? [];
  return {
    store: flow.store, companyId, now: input.now, wiki: createWikiStore({ store: flow.store, companyId, now: input.now }),
    async heads(project) {
      const found: Array<{ repo: string; commit: string }> = [];
      for (const repository of await repositoriesOf(project)) {
        try { found.push({ repo: repository.name, commit: await input.hostFor(repository).baseBranchHead({ url: repository.url }, repository.defaultBranch, scope) }); } catch { /* a repository the host cannot answer for is left out */ }
      }
      return found;
    },
    async changedPaths(project, repo, base, head) {
      const repository = (await repositoriesOf(project)).find((entry) => entry.name === repo);
      const host = repository === undefined ? undefined : input.hostFor(repository);
      if (repository === undefined || host?.compareChanges === undefined) return undefined;
      const compared = await host.compareChanges({ url: repository.url }, base, head, scope);
      return compared.complete ? new Set(compared.files.flatMap((file) => (file.previousPath === undefined ? [file.path] : [file.path, file.previousPath]))) : undefined;
    },
    read: (project) => projectCitationReader({
      projects: flow.projects,
      fileAt: (repository, path, commit, read) => input.hostFor(repository).fileAtRevision({ url: repository.url }, path, commit, scope, read),
      kindOf: async (repository, path, commit, read) => (await input.hostFor(repository).pathKind?.({ url: repository.url }, path, commit, scope, read)) ?? "file",
    }, project),
  };
}

export interface WikiAlwaysInputs {
  companyId: OrgId;
  store: DocumentStore;
  now: () => number;
  drift: WikiDriftDeps;
  /** The automatic build's seams (`start` goes through `createHostedWikiRefresh`). Absent: only the free check runs. */
  auto?: WikiAutoDeps | undefined;
  log: (entry: Record<string, unknown>) => void;
}

/** The free check for one project, at most hourly (from its last try, whatever it found), with no page started after `deadline`. */
async function driftIfDue(inputs: WikiAlwaysInputs, project: string, deadline: number, report: { drifted: number; repinned: number; changed: number }): Promise<void> {
  const state = await readWikiDriftState(inputs.drift, project);
  if (state !== undefined && inputs.now() - Date.parse(state.triedAt ?? state.checkedAt) < WIKI_DRIFT_EVERY_MS) return;
  const drifted = await runWikiDrift(inputs.drift, project, { deadline });
  if (drifted.outcome !== "checked") return;
  report.drifted += 1; report.repinned += drifted.pagesRepinned; report.changed += drifted.pagesChanged;
}

/** One pass over the company's projects, within `budgetMs`. Returns a small report for the log. */
export function createWikiAlways(inputs: WikiAlwaysInputs): CoreService {
  return {
    async pass(options) {
      const until = inputs.now() + options.budgetMs;
      const report = { projects: 0, drifted: 0, repinned: 0, changed: 0, auto: 0 };
      for (const project of await companyProjects(inputs.store, inputs.companyId)) {
        if (inputs.now() >= until - 1_500) break;
        report.projects += 1;
        try {
          if (inputs.auto !== undefined && (await runWikiAuto(inputs.auto, project)).outcome === "started") report.auto += 1;
          await driftIfDue(inputs, project, until - 1_500, report);
        } catch (error) {
          inputs.log({ event: "wiki.always_failed", companyId: inputs.companyId, error: error instanceof Error ? error.name : "unknown" });
        }
      }
      return report;
    },
  };
}

/** The company's services with the wiki's always-on work run in the pass of `notify-deliver`, after the notices, with what is left of the pass (up to `WIKI_ALWAYS_MAX_MS`). Unchanged when `always` is undefined. */
export function withWikiAlways(services: Partial<Record<CoreServiceName, CoreService>>, input: { always: CoreService | undefined; companyId: string; now: () => number; log: (entry: Record<string, unknown>) => void }): Partial<Record<CoreServiceName, CoreService>> {
  const { always } = input;
  if (always === undefined) return services;
  const notices = services["notify-deliver"];
  return {
    ...services,
    "notify-deliver": {
      async pass(options) {
        const started = input.now();
        const report = notices === undefined ? { skipped: "no_notification_transport" } : await notices.pass(options);
        const left = options.budgetMs - (input.now() - started);
        if (left < WIKI_ALWAYS_MIN_MS) return report;
        const done = await always.pass({ budgetMs: Math.min(left, WIKI_ALWAYS_MAX_MS) }).catch((error: unknown) => {
          input.log({ event: "wiki.always_pass_failed", companyId: input.companyId, error: error instanceof Error ? error.name : "unknown" });
          return undefined;
        });
        return { ...report, ...(done === undefined ? {} : { wikiAlways: done }) };
      },
    },
  };
}
