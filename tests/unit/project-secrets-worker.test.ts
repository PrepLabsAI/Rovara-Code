// SECRETS slice 1, the worker half (worker/src/project-secrets.ts): a setup command that names project secrets gets them in ITS OWN environment for its one run, its output is redacted in every spelling, a name
// that is not set stops the line before anything runs, and nothing but the exchange's fixed words ever leaves a failure. Every value is a FAKE built at runtime.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ProjectCommand, ProjectSecretsAnswer } from "@agentx/contracts";
import { PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { RunnerKillUnconfirmedError } from "../../packages/worker/src/collected-process.js";
import { createProjectSecretsInjection, createProjectSecretsProvider, secretNamesOfCommands, PROJECT_SECRETS_UNAVAILABLE_WORDS } from "../../packages/worker/src/project-secrets.js";
import type { PreparationCommandRunner } from "../../packages/worker/src/prepare.js";
import { SECRET_LINE_MARKER } from "../../packages/worker/src/secret-line-guard.js";

// The workspace root a preparation passes every command: a real folder, because every command is followed by a search of it (secret-line-guard.ts).
let ROOT = "";
beforeAll(async () => { ROOT = await mkdtemp(join(tmpdir(), "zz-psw-")); });
afterAll(async () => { await rm(ROOT, { recursive: true, force: true }); });
const MARK = expect.any(String) as unknown as string;

const fakeValue = (tag: string): string => ["sk", "test", tag.padEnd(24, "x")].join("_");
const STRIPE = fakeValue("StripeOne");
const DB = fakeValue("DatabaseOne");
const command = (extra: Partial<ProjectCommand> = {}): ProjectCommand => ({ cwd: "repo/api", executable: "node", args: ["seed.js"], timeoutSeconds: 60, ...extra });
const answer = (values: Record<string, string>, missing: string[] = []): ProjectSecretsAnswer => ({ values, missing });
const ok = (stdout = "", stderr = ""): Awaited<ReturnType<PreparationCommandRunner>> => ({ exitCode: 0, stdout, stderr });

describe("a command that names secrets", () => {
  // MUTANT E1: the values go to every command, or stay in the caller's copy of the command (and so in the failure words and the manifest).
  it("gets them in its own environment for its one run; a command that names none is run exactly as it was, and the caller's copy never holds a value", async () => {
    const seen: ProjectCommand[] = [];
    const run: PreparationCommandRunner = async (cmd) => { seen.push(cmd); return ok(); };
    const provider = vi.fn(async () => answer({ STRIPE_KEY: STRIPE, DATABASE_URL: DB }));
    const injection = createProjectSecretsInjection({ names: ["STRIPE_KEY", "DATABASE_URL"], provider });
    const wrapped = injection.wrap(run);
    const named = command({ secretNames: ["STRIPE_KEY"], env: { NODE_ENV: "test" } });
    const plain = command({ args: ["build.js"] });
    await wrapped(named, 1, ROOT);
    await wrapped(plain, 2, ROOT);
    await wrapped(command({ secretNames: ["DATABASE_URL"] }), 3, ROOT);
    // Every command after the fetch carries the sweep marker (a made-up id, never a value), and nothing else of the injection.
    expect(seen[0]).toStrictEqual({ cwd: "repo/api", executable: "node", args: ["seed.js"], timeoutSeconds: 60, env: { NODE_ENV: "test", STRIPE_KEY: STRIPE, [SECRET_LINE_MARKER]: MARK } });
    expect(seen[1]).toStrictEqual({ ...plain, env: { [SECRET_LINE_MARKER]: MARK } });
    expect(seen[1]?.env?.[SECRET_LINE_MARKER]).toBe(seen[0]?.env?.[SECRET_LINE_MARKER]);
    expect(seen[2]?.env).toStrictEqual({ DATABASE_URL: DB, [SECRET_LINE_MARKER]: MARK });
    expect(JSON.stringify(named)).not.toContain(STRIPE);
    expect(Object.keys(seen[0] ?? {})).not.toContain("secretNames");
    // One request for the whole preparation, however many commands.
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith(["STRIPE_KEY", "DATABASE_URL"]);
  });

  // MUTANT E2: a secret carries over from one command to the next (a shared env object is mutated).
  it("does not leave a secret behind for the next command", async () => {
    const seen: ProjectCommand[] = [];
    const wrapped = createProjectSecretsInjection({ names: ["STRIPE_KEY"], provider: async () => answer({ STRIPE_KEY: STRIPE }) }).wrap(async (cmd) => { seen.push(cmd); return ok(); });
    const shared = { NODE_ENV: "test" };
    await wrapped(command({ secretNames: ["STRIPE_KEY"], env: shared }), 0, ROOT);
    await wrapped(command({ env: shared }), 1, ROOT);
    expect(shared).toStrictEqual({ NODE_ENV: "test" });
    expect(seen[1]?.env).toStrictEqual({ NODE_ENV: "test", [SECRET_LINE_MARKER]: MARK });
  });

  it("runs a command that names nothing exactly as it was until the first fetch", async () => {
    const seen: ProjectCommand[] = [];
    const wrapped = createProjectSecretsInjection({ names: ["STRIPE_KEY"], provider: async () => answer({ STRIPE_KEY: STRIPE }) }).wrap(async (cmd) => { seen.push(cmd); return ok(); });
    const plain = command({ args: ["build.js"] });
    await wrapped(plain, 0, ROOT);
    expect(seen[0]).toBe(plain);
  });
});

describe("what the command prints", () => {
  // MUTANT R1: output is returned as it came (a script that echoes its key shows it in the manifest, the pull request and the model's context).
  it("is redacted in every spelling of each value, in stdout, stderr and an error's message", async () => {
    const b64 = Buffer.from(STRIPE).toString("base64");
    const run: PreparationCommandRunner = async () => ok(`key=${STRIPE}\nupper=${STRIPE.toUpperCase()}\nurl=${encodeURIComponent(STRIPE)}\nb64=${b64}`, `+ node seed.js ${DB}`);
    const injection = createProjectSecretsInjection({ names: ["STRIPE_KEY", "DATABASE_URL"], provider: async () => answer({ STRIPE_KEY: STRIPE, DATABASE_URL: DB }) });
    const result = await injection.wrap(run)(command({ secretNames: ["STRIPE_KEY", "DATABASE_URL"] }), 0, ROOT);
    for (const text of [result.stdout, result.stderr]) for (const value of [STRIPE, DB, STRIPE.toUpperCase(), b64, encodeURIComponent(STRIPE)]) expect(text).not.toContain(value);
    expect(result.stdout).toContain("<redacted>");
    expect(injection.scrub(`failed: ${STRIPE}`)).not.toContain(STRIPE);

    const throwing = createProjectSecretsInjection({ names: ["STRIPE_KEY"], provider: async () => answer({ STRIPE_KEY: STRIPE }) }).wrap(async () => { throw new Error(`could not start with ${STRIPE}`); });
    const error = await throwing(command({ secretNames: ["STRIPE_KEY"] }), 0, ROOT).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(STRIPE);
  });

  it("lets a stop that could not be confirmed pass as itself", async () => {
    const stop = new RunnerKillUnconfirmedError({ kind: "local" });
    const wrapped = createProjectSecretsInjection({ names: ["STRIPE_KEY"], provider: async () => answer({ STRIPE_KEY: STRIPE }) }).wrap(async () => { throw stop; });
    await expect(wrapped(command({ secretNames: ["STRIPE_KEY"] }), 0, ROOT)).rejects.toBe(stop);
  });

  it("remembers the values for the saved-image build's secret scan, in memory only", async () => {
    const injection = createProjectSecretsInjection({ names: ["STRIPE_KEY"], provider: async () => answer({ STRIPE_KEY: STRIPE }) });
    expect(injection.values()).toEqual([]);
    await injection.wrap(async () => ok())(command({ secretNames: ["STRIPE_KEY"] }), 0, ROOT);
    expect(injection.values()).toEqual([STRIPE]);
  });
});

describe("a command that cannot have what it asked for does not run", () => {
  // MUTANT M1: a name that is not set is skipped and the line runs without it (a half-configured install or test that passes by accident).
  it("a name that is not set stops the line, with fixed words, before anything runs", async () => {
    const run = vi.fn(async () => ok());
    const wrapped = createProjectSecretsInjection({ names: ["STRIPE_KEY", "DATABASE_URL"], provider: async () => answer({ STRIPE_KEY: STRIPE }, ["DATABASE_URL"]) }).wrap(run);
    const result = await wrapped(command({ secretNames: ["STRIPE_KEY", "DATABASE_URL"] }), 0, ROOT);
    expect(run).not.toHaveBeenCalled();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toBe(PROJECT_SECRET_WORDS.lineMissing(["DATABASE_URL"]));
    expect(result.stderr).not.toContain(STRIPE);
    // A line that needs only the one that is set still runs.
    expect((await wrapped(command({ secretNames: ["STRIPE_KEY"] }), 1, ROOT)).exitCode).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
  });

  // MUTANT M2: no way to get them (no provider, a provider that fails) runs the line anyway.
  it("with no provider, or one that fails, the line does not run, and the failure is the same fixed words whatever the cause", async () => {
    const run = vi.fn(async () => ok());
    for (const provider of [undefined, async () => { throw new Error(`down ${STRIPE}`); }]) {
      const result = await createProjectSecretsInjection({ names: ["STRIPE_KEY"], provider }).wrap(run)(command({ secretNames: ["STRIPE_KEY"] }), 0, ROOT);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toBe(PROJECT_SECRETS_UNAVAILABLE_WORDS);
    }
    expect(run).not.toHaveBeenCalled();
    // And a command naming nothing is untouched by a missing provider.
    expect((await createProjectSecretsInjection({ names: [], provider: undefined }).wrap(run)(command(), 0, ROOT)).exitCode).toBe(0);
  });
});

describe("asking the broker", () => {
  const invocation = { workspaceId: "w1", operationId: "o1", payload: { repositoryGrant: "grant-1" } } as never;
  it("posts the names to the preparation's own route with its grant, and nothing else", async () => {
    const send = vi.fn((...args: [string, RequestInit]) => Promise.resolve(new Response(JSON.stringify({ values: { STRIPE_KEY: STRIPE }, missing: [] }), { status: args.length > 0 ? 200 : 500 })));
    const got = await createProjectSecretsProvider({ controlPlaneUrl: "https://core.example/", invocation, fetchImplementation: send as unknown as typeof fetch })(["STRIPE_KEY"]);
    expect(got).toStrictEqual({ values: { STRIPE_KEY: STRIPE }, missing: [] });
    expect(send.mock.calls[0]?.[0]).toBe("https://core.example/v1/internal/workspaces/w1/operations/o1/project-secrets");
    const init = send.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toStrictEqual({ "content-type": "application/json", "x-agentx-repository-grant": "grant-1" });
    expect(init.body).toBe(JSON.stringify({ names: ["STRIPE_KEY"] }));
  });

  it("says fixed words for a refusal, a bad answer and an unreachable broker, never what the broker said", async () => {
    const make = (fetchImplementation: typeof fetch) => createProjectSecretsProvider({ controlPlaneUrl: "https://core.example", invocation, fetchImplementation });
    for (const fetchImplementation of [
      async () => new Response(JSON.stringify({ error: { message: `no ${STRIPE}` } }), { status: 403 }),
      async () => new Response("not json", { status: 200 }),
      async () => new Response(JSON.stringify({ values: { lower: "x" }, missing: [] }), { status: 200 }),
      async () => { throw new Error(`down ${STRIPE}`); },
    ] as Array<typeof fetch>) {
      const error = await make(fetchImplementation)(["STRIPE_KEY"]).catch((caught: Error) => caught);
      expect((error as Error).message).toBe(PROJECT_SECRETS_UNAVAILABLE_WORDS);
    }
  });

  it("collects each name once from the commands", () => {
    expect(secretNamesOfCommands([command({ secretNames: ["A_KEY", "B_KEY"] }), command(), command({ secretNames: ["B_KEY", "C_KEY"] })])).toEqual(["A_KEY", "B_KEY", "C_KEY"]);
  });
});
