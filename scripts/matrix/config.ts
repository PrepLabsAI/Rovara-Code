// The matrix's config and its locks. Everything here runs BEFORE any request: a config that is not exactly a beta config is refused with sentences, and a sentence never repeats a value that could be a secret
// (an environment variable name that is not a plain name is not echoed). The config holds the NAMES of environment variables, never a value: run under `asm-exec` (or CodeBuild's own secret variables), so each
// secret resolves at run time and never enters a task, a prompt, a message or a record.
import { z } from "zod";
import { ENV_NAME, normalizeHost } from "../test-deploy-smoke-config.js";

/** Trials per cell when nothing says otherwise: the D1 gate reads a cell only at three judged trials. */
export const DEFAULT_TRIALS = 3;

const envName = z.string().regex(ENV_NAME, "must be the NAME of an environment variable (capitals, digits and underscores); the value is not shown");
const hostName = z.string().regex(/^[A-Za-z0-9.-]+$/u, "must hold host names only (no scheme, path or port)");
const slug = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, "must be owner/name");

const fixtureRepo = z.object({ repo: slug, baseTag: z.string().min(1).max(100), defaultBranch: z.string().min(1).max(100).default("main") }).strict();

export const MatrixConfigSchema = z.object({
  environment: z.literal("beta", { error: 'must be "beta": the matrix never runs against anything else' }),
  /** Every host a request may go to: Rovara's beta address. */
  betaHosts: z.array(hostName).min(1),
  /** Hosts that are prod: refused even if listed in betaHosts. Required and not empty: a second lock beside the allowlist. */
  prodHosts: z.array(hostName).min(1),
  apiUrl: z.string().url(),
  /** The host task links must be on to be shown in the scoreboard. */
  webHost: hostName,
  /** The signed-in bot people. v0 needs the owner; the other roles come with the control cells. */
  bots: z.object({ owner: z.object({ tokenEnv: envName }).strict() }).strict(),
  /** Repo key (the cells') to the beta project's name AS IT IS ON BETA (the project's id: the fixture's name with the suffix beta gave it). */
  projects: z.record(z.string(), z.string().min(1).max(100)),
  /** Repo keys whose beta project does not exist yet. A cell on one of these is reported "needs project": it is not run, not scored, and never counts as a platform failure. */
  needsProject: z.array(z.string().min(1).max(100)).default([]),
  hidden: z.object({ repo: slug, tokenEnv: envName, ref: z.string().min(1).max(100).default("main") }).strict(),
  fixtures: z.object({ tokenEnv: envName, repos: z.record(z.string(), fixtureRepo) }).strict(),
  pair: z.object({ codeShaParameter: z.string().min(1), cloudStackName: z.string().min(1), cloudOutputKey: z.string().min(1).default("DeployedCloudSha"), region: z.string().min(1).optional() }).strict(),
  concurrency: z.number().int().min(1).max(15).default(3),
  /** Open workspaces one bot may hold (the platform's own cap is 3). */
  perBotCap: z.number().int().min(1).max(3).default(3),
  pollSeconds: z.number().int().min(2).max(60).default(8),
  /** The run stops starting trials once this much has been spent. */
  budgetUsd: z.number().positive().max(1000).default(30),
  /** Trials per cell. The freeze-exit gate (D1) needs three judged trials of each of W1 to W10, so three is the default. */
  trials: z.number().int().min(1).max(10).default(DEFAULT_TRIALS),
  sandbox: z.object({ dockerBin: z.string().min(1).default("docker") }).strict().default({ dockerBin: "docker" }),
}).strict();
export type MatrixConfig = z.infer<typeof MatrixConfigSchema>;

const ownerOf = (repo: string): string => repo.split("/")[0]!.toLowerCase();

/** The locks that read the whole config: where requests go, and that the hidden repo is not where the fixtures are. */
function lockProblems(config: MatrixConfig): string[] {
  const problems: string[] = [];
  const prod = new Set(config.prodHosts.map(normalizeHost));
  const beta = new Set(config.betaHosts.map(normalizeHost));
  for (const host of beta) if (prod.has(host)) problems.push(`${host} is a prod host and is in betaHosts`);
  const api = new URL(config.apiUrl);
  const apiHost = normalizeHost(api.hostname);
  if (api.protocol !== "https:") problems.push("apiUrl must be https");
  if (api.username !== "" || api.password !== "") problems.push("apiUrl must not carry a user name or password");
  if (prod.has(apiHost)) problems.push(`apiUrl points at ${apiHost}, which is prod`);
  else if (!beta.has(apiHost)) problems.push(`apiUrl points at ${apiHost}, which is not in betaHosts`);
  if (prod.has(normalizeHost(config.webHost))) problems.push("webHost is a prod host");
  const fixtureOwners = new Set(Object.values(config.fixtures.repos).map((fixture) => ownerOf(fixture.repo)));
  for (const key of config.needsProject) if (config.projects[key] !== undefined) problems.push(`${key} is in both projects and needsProject: it has a beta project or it does not`);
  if (fixtureOwners.has(ownerOf(config.hidden.repo))) problems.push("the hidden repo is in an organization that also holds fixture repos: it must live where the beta GitHub App is not installed");
  return problems;
}

/** The problems with a config: its shape, a secret reference left in it, and where it would send requests. Empty when it is a beta matrix config. */
export function configProblems(raw: unknown): string[] {
  if (JSON.stringify(raw ?? null).includes("{{resolve:")) return ["the config holds a secret reference ({{resolve:...}}): it names environment variables only, and asm-exec resolves the secrets into them at run time"];
  const parsed = MatrixConfigSchema.safeParse(raw);
  if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.length === 0 ? "config" : issue.path.join(".")}: ${issue.message}`);
  return lockProblems(parsed.data);
}

export function parseMatrixConfig(text: string): MatrixConfig {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error("the matrix config is not readable JSON"); }
  const problems = configProblems(raw);
  if (problems.length > 0) throw new Error(`the matrix config is refused:\n- ${problems.join("\n- ")}`);
  return MatrixConfigSchema.parse(raw);
}

/** The repo keys the chosen cells need that the config does not map to a project or a fixture repo. A key listed in `needsProject` is known to have no project yet: it is reported apart (see `cellsNeedingProject`), not as missing. */
export function missingRepoKeys(config: MatrixConfig, keys: readonly string[]): string[] {
  return [...new Set(keys)].filter((key) => !config.needsProject.includes(key) && (config.projects[key] === undefined || config.fixtures.repos[key] === undefined));
}

/** Splits cells into those that can run and those whose repo key is waiting for a beta project ("needs project"). */
export function splitNeedsProject<T extends { repo: string }>(config: Pick<MatrixConfig, "needsProject">, cells: readonly T[]): { runnable: T[]; needsProject: T[] } {
  return { runnable: cells.filter((cell) => !config.needsProject.includes(cell.repo)), needsProject: cells.filter((cell) => config.needsProject.includes(cell.repo)) };
}
