// The deployment's seams for the Get ready session (SESSION-1): the project's code repositories with their code hosts (the same list the answers and the scan read), the heads the run is pinned to, and the scan of one
// repository through SCAN's memo, which the worker's `repo_result` callback uses to assign each line's source.
import type { FixtureDrafting } from "../core/test-env/fixture-drafting.js";
import { BROKER_SETTINGS, LEGACY_INSTALL_LAYOUT, WORKER_SETTING_PARAMETERS, codeRepositoriesOf, environmentSettingsPrefix, type AuditSink, type DocumentStore, type OrgId } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { codeHostForRecord } from "../plugins/routing.js";
import { autoSaveEnvironment, type AutoSaveRow } from "../core/environment/auto-save.js";
import { scanRepositoryOf, type ScanRepositoryHandle } from "../core/environment/scan.js";
import { environmentRepositoriesOf } from "../core/environment/store.js";
import { recordRunInProfile, type ProfileRow } from "../core/environment/profile-run.js";
import { recordSetupBaseline, type SetupBaselineOutcome } from "../core/test-env/setup-baseline.js";
import { effectiveState, readProjectSecretRows } from "../core/project-secrets/store.js";
import type { RunScope } from "../core/environment/keys.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";

export type SessionRepositories = (companyId: OrgId, project: string) => Promise<{ handles: readonly ScanRepositoryHandle[]; names: readonly string[] } | undefined>;

/**
 * Where the install's worker settings live in SSM (`/agentx/<environment>/`): the variable a named install's broker is given, or, for the legacy install (layout "legacy", AGENTX_ENV "production"), which names no variable
 * but keeps the very same parameters under `/agentx/production/` and gives its broker the read, the prefix its own template already uses (LEGACY-PREFIX). A laptop install has none.
 */
export function workerSettingsPrefixOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const named = env["AGENTX_E2E_AGENT_SETTINGS_PREFIX"];
  if (named !== undefined && named !== "") return named;
  const environment = env["AGENTX_ENV"];
  return env[BROKER_SETTINGS.installLayout.variable] === LEGACY_INSTALL_LAYOUT && environment === "production" ? environmentSettingsPrefix(environment) : undefined;
}

/**
 * The image workers run on now: the install's worker image setting (SSM `<settings prefix>worker-image`, read through the broker's own parameter reader; it is the value every worker machine is launched with and reports
 * as its own image). Read at most once a minute. A broker that cannot name the prefix or read the setting answers undefined, and a Continue then keeps nothing. A laptop install (no SSM) names it by `AGENTX_SANDBOX_IMAGE`.
 */
export function workerImageSource(input: { env: Readonly<Record<string, string | undefined>>; read?: ((names: readonly string[]) => Promise<ReadonlyMap<string, string>>) | undefined; now?: () => number }): () => Promise<string | undefined> {
  const prefix = workerSettingsPrefixOf(input.env);
  const now = input.now ?? Date.now;
  let cached: { at: number; value: string | undefined } | undefined;
  return async () => {
    if (prefix === undefined || prefix === "" || input.read === undefined) return input.env["AGENTX_SANDBOX_IMAGE"] || undefined;
    if (cached !== undefined && now() - cached.at < 60_000) return cached.value;
    const name = `${prefix}${WORKER_SETTING_PARAMETERS.workerImage}`;
    const value = await input.read([name]).then((found) => found.get(name), () => undefined);
    cached = { at: now(), value: value === undefined || value === "" ? undefined : value };
    return cached.value;
  };
}

/** The project's code repositories of THIS company, each with its code host. A repository whose host cannot be resolved throws: the caller answers unavailable, never over a shorter list. */
export function sessionRepositories(input: { companyId: OrgId; projects: Pick<TaskFlowDeps["projects"], "latest">; registry: Parameters<typeof codeHostForRecord>[0] }): SessionRepositories {
  return async (companyId, project) => {
    if (companyId !== input.companyId) return undefined;
    const latest = await input.projects.latest(project);
    return latest === undefined ? undefined : {
      names: latest.definition.repositories.map((repository) => repository.name),
      handles: codeRepositoriesOf(latest.definition).map((repository) => ({
        name: repository.name, defaultBranch: repository.defaultBranch, repository: { url: repository.url }, scope: { orgId: input.companyId },
        host: codeHostForRecord(input.registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
      })),
    };
  };
}

/** The commit each of the project's code repositories is at now (the default branch's head): what a session pins. */
export async function sessionHeads(repositories: SessionRepositories, companyId: OrgId, project: string): Promise<Map<string, string>> {
  const found = await repositories(companyId, project);
  if (found === undefined) throw new Error("no such project");
  return new Map(await Promise.all(found.handles.map(async (handle): Promise<[string, string]> => [handle.name, await handle.host.baseBranchHead(handle.repository, handle.defaultBranch, handle.scope)])));
}

/** The scan of one repository through the memo (undefined when the project or repository is not there). */
export function sessionScan(input: { companyId: OrgId; store: Pick<DocumentStore, "get" | "put">; now: () => number; repositories: SessionRepositories; log?: ((entry: Record<string, unknown>) => void) | undefined }): (project: string, repo: string) => Promise<ScanRepo | undefined> {
  return async (project, repo) => {
    const handle = (await input.repositories(input.companyId, project))?.handles.find((candidate) => candidate.name === repo);
    return handle === undefined ? undefined : scanRepositoryOf({ store: input.store, orgId: input.companyId, project, now: input.now, log: input.log }, handle);
  };
}

/**
 * SAVE: what a stored repository row of a Get ready run does next: saved by Rovara itself when it is clean (auto-save.ts). The project's repositories are read as the project lists them now; a project or repository that is
 * no longer there, a row that is not clean and a save that lost to a person's all leave the draft for a person. Never throws into the report.
 */
export function sessionAutoSave(input: { companyId: OrgId; store: DocumentStore; now: () => number; audit: AuditSink; projects: Pick<TaskFlowDeps["projects"], "latest">; log?: ((entry: Record<string, unknown>) => void) | undefined }): (run: RunScope, row: AutoSaveRow) => Promise<void> {
  return async (run, row) => {
    try {
      const repositories = environmentRepositoriesOf((await input.projects.latest(run.project))?.definition.repositories);
      const repository = repositories.find((candidate) => candidate.name === row.repo);
      if (repository === undefined) return;
      const result = await autoSaveEnvironment({ store: input.store, now: input.now, audit: input.audit }, { orgId: input.companyId, project: run.project, repository, repositories, taskId: run.taskId, row });
      input.log?.({ event: "environment.auto_save", outcome: "saved" in result ? "saved" : result.skipped });
    } catch (error) {
      input.log?.({ event: "environment.auto_save", outcome: "failed", error: error instanceof Error ? error.name : "unknown" });
    }
  };
}

/**
 * ONE-PLAN 1210 M6b: what a stored repository row of a Get ready run proved is folded into the project's profile (profile-run.ts), with the run as evidence. The names of the project's stored secrets are read (names and
 * states only, never a value) so an app that needs a secret nobody stored reads "needs STRIPE_KEY" and not "unknown". Best effort and never throws into the report.
 */
export function sessionProfile(input: { companyId: OrgId; store: DocumentStore; now: () => number; repositories: SessionRepositories; /** Fakes of the outside APIs the repository calls are drafted at the end of Get ready (bounded, never fails the run). */ fixtureDrafting?: FixtureDrafting | undefined }): (run: RunScope, row: Record<string, unknown>, scan: ScanRepo | undefined, baseline?: SetupBaselineOutcome) => Promise<void> {
  return async (run, row, scan, baseline) => {
    const found = await input.repositories(input.companyId, run.project);
    const repo = typeof row["repo"] === "string" ? row["repo"] : "";
    const handle = found?.handles.find((candidate) => candidate.name === repo);
    if (found === undefined || handle === undefined) return;
    const secretsStored = async (project: string): Promise<ReadonlySet<string>> =>
      new Set((await readProjectSecretRows(input.store, input.companyId, project)).filter((secret) => effectiveState(secret, input.now()) === "set").map((secret) => secret.name));
    await recordRunInProfile({ store: input.store, now: input.now, secretsStored }, { orgId: input.companyId, project: run.project, taskId: run.taskId, handle, row: row as unknown as ProfileRow, scan, repositoryCount: found.handles.length, baseline });
    if (typeof row["commit"] === "string" && /^[a-f0-9]{40,64}$/u.test(row["commit"])) await input.fixtureDrafting?.atGetReady({ project: run.project, handle, commit: row["commit"] }).catch(() => undefined);
  };
}

/**
 * ONE-PLAN 1210 M6a: what a Get ready row's test checks said becomes the project's test baseline, through `recordSetupBaseline` (core/test-env/setup-baseline.ts, which holds the trust boundary and does every check). This
 * wiring only supplies what the broker knows about the run: the company (this install's), the project and task (from the authenticated run, never the body) and the repository's default branch from the project's own record.
 * It is passed to the Get ready callback and to nothing else.
 */
export function sessionBaseline(input: { companyId: OrgId; store: DocumentStore; now: () => number; env?: NodeJS.ProcessEnv | undefined; projects: Pick<TaskFlowDeps["projects"], "latest">; repositories: SessionRepositories }): (run: RunScope, row: { repo: string; commit: string; outcome: string; verified: boolean; checks: Parameters<typeof recordSetupBaseline>[1]["checks"] }) => Promise<SetupBaselineOutcome> {
  return async (run, row) => {
    const handle = (await input.repositories(input.companyId, run.project))?.handles.find((candidate) => candidate.name === row.repo);
    if (handle === undefined) return { stored: false, reason: "project_unreadable" };
    return recordSetupBaseline({ store: input.store, now: input.now, env: input.env, projects: input.projects }, { orgId: input.companyId, project: run.project, taskId: run.taskId, repo: row.repo, commit: row.commit, branch: handle.defaultBranch, outcome: row.outcome, verified: row.verified, checks: row.checks });
  };
}
