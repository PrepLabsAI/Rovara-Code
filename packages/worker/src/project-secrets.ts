// A project's secrets, on the worker (SECRETS slice 1). A setup line a PERSON wrote may name project secrets (`secretNames` on its command: names only). At `prepare` the worker asks the broker for them ONCE, by name,
// with the preparation's own repository grant (the broker releases a name only to a whole, running preparation, and only if the pinned Environment's person-written lines declare it: core/project-secrets/exchange.ts).
//
// What this file guarantees (each has a test):
//   - THE VALUE GOES TO ONE COMMAND'S `env` AND NOWHERE ELSE. `wrap` adds the secrets a command names to that command's own environment for that one run. The command is never changed in the caller's hands (the
//     caller's copy has no values), so the failure words, the manifest and the setup outcome never see one.
//   - EVERYTHING EVERY LATER COMMAND PRINTS IS REDACTED too (round 2, M1): once the values are fetched, the stdout, stderr and the error message of every command of the preparation, named or not, are redacted in every
//     spelling of each value (service-env.ts `createServiceRedactor`, which also applies the contracts' general credential rule). A value reaches a later line through the shell session's exports or a daemon's log.
//     `scrub` does the same for any other text the preparation writes (the failure line of the manifest).
//   - NOTHING IS LEFT BEHIND (round 2, M2): after every command the workspace and the repositories' history are searched for the value (secret-line-guard.ts); a hit stops the preparation and taints the workspace.
//     Every command carries a marker the container runner sweeps for, so no process a line started keeps the value in its environment.
//   - A NAME THAT IS NOT SET STOPS THE LINE, with fixed words, before anything runs. A broker that cannot be reached, or says no, stops it the same way: the line never runs without what it asked for.
//   - A COMMAND THAT NAMES SECRETS, WITH NO WAY TO GET THEM, DOES NOT RUN. The values are remembered in memory only, for the saved-image build's secret scan (`values()`); they are never written by this file.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { PROJECT_SECRET_VALUE_MIN, PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { ProjectSecretsAnswerSchema, type ProjectCommand, type ProjectSecretsAnswer, type WorkerInvocation } from "@agentx/contracts";
import { RunnerKillUnconfirmedError } from "./collected-process.js";
import type { PreparationCommandRunner } from "./prepare.js";
import type { CommandResult } from "./readiness.js";
import { RegistryTokenLeakError, gitStates, gitStatesDiffer, workspaceHoldsToken } from "./registry-guard.js";
import { SECRET_LEAK_WORDS, SECRET_LINE_MARKER, ProjectSecretLeakError } from "./secret-line-guard.js";
import { createServiceRedactor } from "./service-env.js";

/** Asks the broker for these names. Throws a fixed-words error on any failure (never the broker's own answer). */
export type ProjectSecretsProvider = (names: readonly string[]) => Promise<ProjectSecretsAnswer>;

export const PROJECT_SECRETS_UNAVAILABLE_WORDS = "Rovara could not get the project's secrets, so this line did not run.";

export function createProjectSecretsProvider(input: {
  controlPlaneUrl: string;
  invocation: Extract<WorkerInvocation, { kind: "prepare" }>;
  fetchImplementation?: typeof fetch;
}): ProjectSecretsProvider {
  const send = input.fetchImplementation ?? fetch;
  const endpoint = `${input.controlPlaneUrl.replace(/\/$/, "")}/v1/internal/workspaces/${input.invocation.workspaceId}/operations/${input.invocation.operationId}/project-secrets`;
  return async (names) => {
    const unavailable = (): never => { throw new Error(PROJECT_SECRETS_UNAVAILABLE_WORDS); };
    let response: Response;
    try {
      response = await send(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agentx-repository-grant": input.invocation.payload.repositoryGrant },
        body: JSON.stringify({ names }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch { return unavailable(); }
    if (!response.ok) return unavailable();
    let body: unknown;
    try { body = await response.json(); } catch { return unavailable(); }
    const parsed = ProjectSecretsAnswerSchema.safeParse(body);
    return parsed.success ? parsed.data : unavailable();
  };
}

/** The names the setup commands ask for, each once. */
export function secretNamesOfCommands(commands: readonly Pick<ProjectCommand, "secretNames">[]): string[] {
  return [...new Set(commands.flatMap((command) => command.secretNames ?? []))];
}

export interface ProjectSecretsInjection {
  /** The runner, with the secrets a command names added to that command's environment, and its output redacted. */
  wrap(run: PreparationCommandRunner): PreparationCommandRunner;
  /** Any text with every value fetched so far (and the general credential rule) redacted: for the lines the preparation itself writes. */
  scrub(text: string): string;
  /** The values fetched so far, for the saved-image build's secret scan. In memory only. */
  values(): readonly string[];
  /** The leak a command's scan found, if one did (later commands do not run once it is set); the caller rethrows it, as for a registry token. */
  leak(): ProjectSecretLeakError | undefined;
  /** One last search once the sandbox is gone, of every file changed since the first value was fetched (a value cannot be written before it exists); throws the leak. Nothing to do when no value was fetched, or when nothing ran since the last clean one. */
  finalCheck(rootPath: string): Promise<void>;
}

/** The injection a preparation was given, or one that serves nothing (a command that names secrets then does not run). */
export const projectSecretsOrNone = (given: ProjectSecretsInjection | undefined): ProjectSecretsInjection => given ?? createProjectSecretsInjection({ names: [], provider: undefined });

/**
 * `names`: every name any setup command asks for (fetched together, once, at the first command that needs one). `provider` absent: the install serves none, and a command that names secrets does not run.
 *
 * Once the values are fetched, EVERY later command of the preparation is held to the same rules, whether or not it names a secret (the shell session carries an `export` to the next line, and a daemon the line
 * started keeps the value): its output and its errors are redacted, its process carries the sweep marker, and after it the workspace is searched for the value (secret-line-guard.ts).
 */
export function createProjectSecretsInjection(input: { names: readonly string[]; provider: ProjectSecretsProvider | undefined; /** Lower scan limits, for a test only. */ scanLimits?: NonNullable<Parameters<typeof workspaceHoldsToken>[0]["limits"]> }): ProjectSecretsInjection {
  let fetched: Promise<ProjectSecretsAnswer> | undefined;
  let redactor = createServiceRedactor([]);
  const seen = new Set<string>();
  const marker = randomUUID();
  let leaked: ProjectSecretLeakError | undefined;
  let gitBaseline: Map<string, string> | undefined;
  let changedSince = 0;
  let heldSince = 0;
  let finalClean = false;
  const fetchOnce = (): Promise<ProjectSecretsAnswer> => {
    fetched ??= (async () => {
      if (input.provider === undefined || input.names.length === 0) throw new Error(PROJECT_SECRETS_UNAVAILABLE_WORDS);
      const answer = await input.provider(input.names);
      for (const value of Object.values(answer.values)) seen.add(value);
      redactor = createServiceRedactor([...seen]);
      return answer;
    })();
    return fetched;
  };
  const refused = (text: string): CommandResult => ({ exitCode: -1, stdout: "", stderr: text });
  const redacted = (error: unknown): unknown => {
    // A stop that could not be confirmed, and a leak, are their own kinds of error the caller must see as they are.
    if (!(error instanceof Error) || error instanceof RunnerKillUnconfirmedError || error instanceof RegistryTokenLeakError) return error;
    const message = redactor.text(error.message);
    return message === error.message ? error : new Error(message);
  };
  /** After a command: the git history, then every file the command changed, for every value held (all spellings). A scan that cannot finish is a leak, as for a registry token. */
  const scan = async (rootPath: string, sinceMs: number = changedSince): Promise<void> => {
    const root = resolve(rootPath);
    const started = Date.now();
    try {
      if (gitBaseline !== undefined && gitStatesDiffer(gitBaseline, await gitStates(root))) throw new ProjectSecretLeakError(SECRET_LEAK_WORDS.history);
      if (await workspaceHoldsToken({ rootPath: root, skip: [], secrets: [...seen].flatMap((value) => [value, value.toUpperCase(), value.toLowerCase()]), issued: [], changedSinceMs: sinceMs, ...(input.scanLimits === undefined ? {} : { limits: input.scanLimits }), minLength: PROJECT_SECRET_VALUE_MIN, packageAreas: "secrets" })) throw new ProjectSecretLeakError(SECRET_LEAK_WORDS.file);
    } catch (error) {
      leaked ??= error instanceof ProjectSecretLeakError ? error : new ProjectSecretLeakError(SECRET_LEAK_WORDS.unfinished);
      throw leaked;
    }
    if (sinceMs === changedSince) changedSince = started - 2_000;
  };
  /** The values the command names, or the refusal that stops it before anything runs. */
  const valuesFor = async (wanted: readonly string[]): Promise<{ given: Record<string, string> } | { stop: CommandResult }> => {
    if (wanted.length === 0) return { given: {} };
    let answer: ProjectSecretsAnswer;
    try { answer = await fetchOnce(); } catch { return { stop: refused(PROJECT_SECRETS_UNAVAILABLE_WORDS) }; }
    const missing = wanted.filter((name) => answer.values[name] === undefined);
    if (missing.length > 0) return { stop: refused(PROJECT_SECRET_WORDS.lineMissing(missing)) };
    return { given: Object.fromEntries(wanted.map((name) => [name, answer.values[name]!])) };
  };
  /** What a command that ran with a value held leaves: a stop that could not be confirmed and a leak pass as themselves; otherwise the workspace is searched, then the result or the error is redacted. */
  const settle = async (outcome: { result: CommandResult } | { error: unknown }, rootPath: string): Promise<CommandResult> => {
    if ("error" in outcome && outcome.error instanceof RunnerKillUnconfirmedError) throw outcome.error;
    if ("error" in outcome && outcome.error instanceof ProjectSecretLeakError) { leaked ??= outcome.error; throw outcome.error; }
    await scan(rootPath);
    if ("error" in outcome) throw redacted(outcome.error);
    return { ...outcome.result, stdout: redactor.text(outcome.result.stdout), stderr: redactor.text(outcome.result.stderr) };
  };
  return {
    wrap(run) {
      return async (command, index, rootPath, session) => {
        if (leaked !== undefined) throw leaked;
        const wanted = command.secretNames ?? [];
        // Before the first fetch a command that names nothing is run as it is.
        if (wanted.length === 0 && seen.size === 0) return run(command, index, rootPath, session);
        const values = await valuesFor(wanted);
        if ("stop" in values) return values.stop;
        // The repositories' history before the first command that runs with a value held, and the time files are looked at from.
        if (gitBaseline === undefined) {
          gitBaseline = await gitStates(resolve(rootPath));
          changedSince = Date.now() - 2_000;
          heldSince = changedSince;
        }
        finalClean = false;
        const { secretNames: _names, ...plain } = command;
        void _names;
        let outcome: { result: CommandResult } | { error: unknown };
        try { outcome = { result: await run({ ...plain, env: { ...(plain.env ?? {}), ...values.given, [SECRET_LINE_MARKER]: marker } }, index, rootPath, session) }; } catch (error) { outcome = { error }; }
        return settle(outcome, rootPath);
      };
    },
    scrub: (text) => redactor.text(text),
    values: () => [...seen],
    leak: () => leaked,
    finalCheck: async (rootPath) => {
      if (leaked !== undefined) throw leaked;
      if (seen.size === 0 || finalClean) return;
      await scan(rootPath, heldSince);
      finalClean = true;
    },
  };
}
