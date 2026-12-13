// AI behaviour checks: the app's dependencies in the sealed round, installed the clean-proof way (review 1213; CLEAN-PROOF-2 `dependency-store.ts`). Without them an app with any third-party package reads "the app would not start".
//   - WHAT TO INSTALL is decided by the clean proof round's own planner (`planDependencies`) on a fresh checkout of the side's exact commit, written from verified git objects (never the agent's workspace, its `node_modules` or its caches):
//     the same recipes, the same refusals (a private registry Rovara holds no token for, a stack it has no recipe for, a corepack manager it does not know).
//   - HOW: the recipe's lines become the sealed round's install steps (`evalEnvironment: { kind: "install" }`): each runs in its own fresh box BEFORE the round network exists, with no model route, on the shared sandbox network, and writes only
//     into the side's own checkout. Node: the recipe's lockfile install with lifecycle scripts off (npm, Yarn 1), or pnpm's fetch then its offline install. Python: the wheels are downloaded from `requirements.txt`, then installed offline from
//     them into the checkout's user base (the round's `PYTHONUSERBASE`, so the runner's `python3` finds them).
//   - NO RECIPE, NO RUN: an ecosystem whose packages live in a tool cache outside the checkout (Go, Rust, Maven) cannot be carried into the sealed round yet, and a refused plan stays refused: the run is "Couldn't check: Rovara cannot install
//     this app's dependencies in a sealed check round yet" (`no_install_recipe`), never a run without its packages that reads as a broken app.
// A repository with no manifest at all needs nothing: the bare image, byte-identical to before.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { EVAL_INSTALL_COMMANDS_MAX, EvalEnvironmentSchema, type EvalEnvironment, type EvalInstallCommand, type ProjectCommand } from "@agentx/contracts";
import { createProcessCandidateGit } from "../e2e-candidate-source.js";
import { planDependencies, type DependencyPlan, type DependencyPlanResult } from "../dependency-store.js";
import { SANDBOX_CACHE_DIRECTORY } from "../home-cache.js";

export type PromptInstall = { ok: true; environment: EvalEnvironment | undefined } | { ok: false };

const step = (command: Pick<ProjectCommand, "executable" | "args">, cwd: string): EvalInstallCommand => ({ executable: command.executable, args: [...command.args], cwd });
const wheels = `${SANDBOX_CACHE_DIRECTORY}/wheels`;

/** The sealed round's install steps for one plan, or undefined when its ecosystem has no recipe there. */
export function installStepsOf(plan: Pick<DependencyPlan, "ecosystem" | "prefetch" | "install" | "repoPath">): EvalInstallCommand[] | undefined {
  const cwd = plan.repoPath === "" ? "." : plan.repoPath;
  switch (plan.ecosystem) {
    // The prefetch line IS the lockfile install with scripts off (`npm ci --ignore-scripts`, `yarn install --frozen-lockfile --ignore-scripts`): it leaves the tree in the checkout.
    case "npm": case "yarn1": return plan.prefetch.map((command) => step(command, cwd));
    case "pnpm": return [...plan.prefetch, ...plan.install].map((command) => step(command, cwd));
    // The recipe's download, then its offline install from those wheels, into the checkout's user base (the recipe's virtualenv would not be on the runner's path).
    case "pip": return [
      ...plan.prefetch.map((command) => step(command, cwd)),
      { executable: "python3", args: ["-m", "pip", "install", "--user", "--disable-pip-version-check", "--no-index", "--find-links", wheels, "-r", "requirements.txt"], cwd },
    ];
    default: return undefined;
  }
}

/** The install environment for one planner result: the steps of every plan, or `{ ok: false }` when it was refused or one plan has no recipe here. */
export function installOf(result: DependencyPlanResult): PromptInstall {
  if (result.refused !== undefined) return { ok: false };
  const commands: EvalInstallCommand[] = [];
  for (const plan of result.plans) {
    const steps = installStepsOf(plan);
    if (steps === undefined) return { ok: false };
    commands.push(...steps);
  }
  if (commands.length === 0) return { ok: true, environment: undefined };
  if (commands.length > EVAL_INSTALL_COMMANDS_MAX) return { ok: false };
  const parsed = EvalEnvironmentSchema.safeParse({ kind: "install", commands });
  return parsed.success ? { ok: true, environment: parsed.data } : { ok: false };
}

/**
 * The install of one side's commit: a fresh checkout of `commit` from the repository's verified objects, planned there, then removed. A planner or checkout that fails is `{ ok: false }` (the run says it cannot install), never a guess.
 * `plan` is a test seam (default: the clean proof round's `planDependencies`).
 */
export async function promptInstallFor(input: {
  directory: string; commit: string; image: string; scratchDir: string; signal: AbortSignal;
  plan?: (args: { checkoutRoot: string; repoPath: string; image: string; commit: string }) => Promise<DependencyPlanResult>;
  materialize?: (repositoryRoot: string, commit: string, destination: string, signal: AbortSignal) => Promise<unknown>;
}): Promise<PromptInstall> {
  let folder: string | undefined;
  try {
    await mkdir(input.scratchDir, { recursive: true, mode: 0o700 });
    folder = await mkdtemp(join(input.scratchDir, "deps-"));
    const checkout = join(folder, "checkout");
    const gitScratch = join(folder, "git");
    await mkdir(gitScratch, { recursive: true, mode: 0o700 });
    await (input.materialize ?? ((root, commit, destination, signal) => createProcessCandidateGit(gitScratch).materializeInto(root, commit, destination, signal)))(input.directory, input.commit, checkout, input.signal);
    return installOf(await (input.plan ?? planDependencies)({ checkoutRoot: checkout, repoPath: ".", image: input.image, commit: input.commit }));
  } catch { return { ok: false }; }
  finally { if (folder !== undefined) await rm(folder, { recursive: true, force: true }).catch(() => undefined); }
}
