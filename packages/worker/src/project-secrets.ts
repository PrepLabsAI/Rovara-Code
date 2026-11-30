// A project's secrets, on the worker (SECRETS slice 1). A setup line a PERSON wrote may name project secrets (`secretNames` on its command: names only). At `prepare` the worker asks the broker for them ONCE, by name,
// with the preparation's own repository grant (the broker releases a name only to a whole, running preparation, and only if the pinned Environment's person-written lines declare it: core/project-secrets/exchange.ts).
//
// What this file guarantees (each has a test):
//   - THE VALUE GOES TO ONE COMMAND'S `env` AND NOWHERE ELSE. `withProjectSecrets` wraps the preparation's command runner: for a command that names secrets it adds them to that command's own environment for that one
//     run. A command that names none is run as it is. The command is never changed in the caller's hands (the caller's copy has no values), so the failure words, the manifest and the setup outcome never see one.
//   - EVERYTHING THE COMMAND PRINTS IS REDACTED before it is returned: stdout, stderr and the message of an error it raises, in every spelling of each value (service-env.ts `createServiceRedactor`, which also applies the
//     contracts' general credential rule). `scrub` does the same for any other text the preparation writes (the failure line of the manifest).
//   - A NAME THAT IS NOT SET STOPS THE LINE, with fixed words, before anything runs. A broker that cannot be reached, or says no, stops it the same way: the line never runs without what it asked for.
//   - A COMMAND THAT NAMES SECRETS, WITH NO WAY TO GET THEM, DOES NOT RUN. The values are remembered in memory only, for the saved-image build's secret scan (`values()`); they are never written by this file.
import { PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { ProjectSecretsAnswerSchema, type ProjectCommand, type ProjectSecretsAnswer, type WorkerInvocation } from "@agentx/contracts";
import { RunnerKillUnconfirmedError } from "./collected-process.js";
import type { PreparationCommandRunner } from "./prepare.js";
import type { CommandResult } from "./readiness.js";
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
}

/** The injection a preparation was given, or one that serves nothing (a command that names secrets then does not run). */
export const projectSecretsOrNone = (given: ProjectSecretsInjection | undefined): ProjectSecretsInjection => given ?? createProjectSecretsInjection({ names: [], provider: undefined });

/**
 * `names`: every name any setup command asks for (fetched together, once, at the first command that needs one). `provider` absent: the install serves none, and a command that names secrets does not run.
 */
export function createProjectSecretsInjection(input: { names: readonly string[]; provider: ProjectSecretsProvider | undefined }): ProjectSecretsInjection {
  let fetched: Promise<ProjectSecretsAnswer> | undefined;
  let redactor = createServiceRedactor([]);
  const seen = new Set<string>();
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
    // A stop that could not be confirmed is its own kind of error the caller must see as it is.
    if (!(error instanceof Error) || error instanceof RunnerKillUnconfirmedError) return error;
    const message = redactor.text(error.message);
    return message === error.message ? error : new Error(message);
  };
  return {
    wrap(run) {
      return async (command, index, rootPath, session) => {
        const wanted = command.secretNames;
        if (wanted === undefined || wanted.length === 0) return run(command, index, rootPath, session);
        let answer: ProjectSecretsAnswer;
        try { answer = await fetchOnce(); } catch { return refused(PROJECT_SECRETS_UNAVAILABLE_WORDS); }
        const missing = wanted.filter((name) => answer.values[name] === undefined);
        if (missing.length > 0) return refused(PROJECT_SECRET_WORDS.lineMissing(missing));
        const { secretNames: _names, ...plain } = command;
        void _names;
        const given = Object.fromEntries(wanted.map((name) => [name, answer.values[name]!]));
        let result: CommandResult;
        try { result = await run({ ...plain, env: { ...(plain.env ?? {}), ...given } }, index, rootPath, session); } catch (error) { throw redacted(error); }
        return { ...result, stdout: redactor.text(result.stdout), stderr: redactor.text(result.stderr) };
      };
    },
    scrub: (text) => redactor.text(text),
    values: () => [...seen],
  };
}
