// TE-H1: the coding agent's own look at a page (`look_at_page`). `lookAtPage` is one side of the evidence capture (the app only in the task sandbox, Chromium only in the executor image sharing the sandbox's network, masks painted
// before the picture leaves the container); the tool bounds the calls and tells the model only fixed words, a picture and a count of console errors. Offline: the runners and the docker CLI are scripted.
import { describe, expect, it } from "vitest";
import { BROWSER_EVIDENCE_EXECUTOR_ENTRY, decodeBrowserEvidenceExecutorPlan, type BrowserEvidenceExecutorLine, type BrowserEvidenceRecipe } from "@agentx/contracts";
import { lookAtPage, type LookAtPageInput, type LookAtPageResult } from "../../packages/worker/src/browser-evidence-run.js";
import { LOOK_AT_PAGE_CALLS_MAX, LOOK_AT_PAGE_WORDS, createLookAtPageTool } from "../../packages/worker/src/browser-look-tool.js";

const SANDBOX = "agentx-task-op1-abcd1234";
const RECIPE: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, readyPath: "/health", routes: [{ path: "/checkout", files: ["src/checkout/**"] }], mask: [".account"] };
const jpeg = (seed: string, size = 500) => { const bytes = new Uint8Array(size); bytes.set([0xff, 0xd8, 0xff]); bytes.fill(seed.charCodeAt(0), 3); return bytes; };
const line = (value: BrowserEvidenceExecutorLine) => `${JSON.stringify(value)}\n`;

function world(over: { appFails?: boolean; probes?: number[]; shot?: Uint8Array; shotFails?: boolean; consoleErrors?: number; execFault?: { timedOut?: boolean }; stopError?: Error } = {}) {
  const log: string[] = [];
  const execs: Array<{ args: string[]; env: Readonly<Record<string, string>> | undefined }> = [];
  let probeIndex = 0;
  const runners: LookAtPageInput["runners"] = {
    kind: "sandbox",
    async runProjectCommand(command, signal) {
      // The run reads the app's package.json first, for a seed step the repository declares (none here): a read, never the app.
      if (command.executable === "cat") return { exitCode: 0, timedOut: false, stdout: "{}", stderr: "" };
      if (command.executable === "node") { const exit = over.probes?.[probeIndex] ?? 0; probeIndex += 1; log.push(`probe(${String(exit)})`); return { exitCode: exit, timedOut: false, stdout: "", stderr: "" }; }
      log.push(`app:${command.executable} ${command.args.join(" ")} PORT=${command.env?.["PORT"] ?? ""} cwd=${command.cwd}`);
      if (over.appFails === true) return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
      return new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { log.push("app-stopped"); reject(over.stopError ?? new Error("aborted")); }, { once: true }); });
    },
  };
  const docker: LookAtPageInput["docker"] = {
    async run(args) { log.push(`docker ${args.join(" ")}`); return { exitCode: 0, signal: undefined, stdout: "", stderr: "", timedOut: false } as never; },
    async execBytes(args, options) {
      const plan = decodeBrowserEvidenceExecutorPlan(args.at(-1));
      execs.push({ args: [...args], env: options.env });
      const shot: BrowserEvidenceExecutorLine = over.shotFails === true ? { t: "shot", route: plan?.routes[0] ?? "", ok: false, reason: "page_did_not_load" }
        : { t: "shot", route: plan?.routes[0] ?? "", ok: true, consoleErrors: over.consoleErrors ?? 0, jpegBase64: Buffer.from(over.shot ?? jpeg("b")).toString("base64") };
      return { exitCode: 0, stdout: Buffer.from(line({ t: "app", status: "ready" }) + line(shot)), stderr: "", ...(over.execFault?.timedOut === true ? { timedOut: true } : {}) };
    },
  };
  const input = (extra: Partial<LookAtPageInput> = {}): LookAtPageInput => ({
    recipe: RECIPE, repositories: [{ repositoryId: "demo", directory: "/work/repo/demo", baseCommitSha: "1".repeat(40) }], rootPath: "/work", runners, sandboxName: SANDBOX, docker, executorImage: "rovara-e2e-executor:test",
    signal: new AbortController().signal, budgetMs: 120_000, route: "/checkout", seccompProfile: () => "/profile/executor-seccomp.json", newName: () => "rovara-be-look1", ...extra,
  });
  return { log, execs, input };
}

describe("looking at one page of the running app", () => {
  it("starts the app in the sandbox on the current tree, takes one picture in the executor image, stops the app, and swaps no code", async () => {
    const w = world({ consoleErrors: 2 });
    const result = await lookAtPage(w.input());
    expect(result).toMatchObject({ ok: true, consoleErrors: 2 });
    expect(result.ok && Array.from(result.jpeg.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    // One capture container, one route, the recipe's masks in its plan, joined to the sandbox's network namespace and nothing else; no environment, no mount.
    expect(w.execs).toHaveLength(1);
    const args = w.execs[0]!.args;
    expect(args).toEqual(expect.arrayContaining(["--network", `container:${SANDBOX}`, "node", BROWSER_EVIDENCE_EXECUTOR_ENTRY]));
    expect(args.some((arg) => arg === "-v" || arg === "--mount" || arg.startsWith("--volume"))).toBe(false);
    expect(w.execs[0]!.env).toBeUndefined();
    const plan = decodeBrowserEvidenceExecutorPlan(args.at(-1));
    expect(plan?.routes).toEqual(["/checkout"]);
    expect(plan?.maskSelectors).toContain(".account");
    expect(plan?.video).toBeUndefined();
    // The app was the project's start command, in the repository's folder, on the recipe's port; it was stopped; the capture container was removed; the code was not swapped.
    expect(w.log.filter((entry) => entry.startsWith("app:"))).toEqual(["app:/bin/sh -c npm run start PORT=4321 cwd=repo/demo"]);
    expect(w.log).toContain("app-stopped");
    expect(w.log.some((entry) => entry.startsWith("docker rm --force"))).toBe(true);
    expect(w.log.some((entry) => entry.startsWith("swap") || entry.includes("restore"))).toBe(false);
  });

  it("says why there is no picture, in fixed words: the app does not start, the port is taken, the page does not load, the capture runs out of time", async () => {
    expect(await lookAtPage(world({ appFails: true }).input())).toEqual({ ok: false, reason: "app_did_not_start" });
    expect(await lookAtPage(world({ probes: [1] }).input())).toEqual({ ok: false, reason: "port_in_use" });
    // The port busy only AFTER the app was stopped (something it left behind) is an app that did not stay clean, not a port that was taken.
    expect(await lookAtPage(world({ probes: [0, 1] }).input())).toEqual({ ok: false, reason: "app_did_not_start" });
    expect(await lookAtPage(world({ shotFails: true }).input())).toEqual({ ok: false, reason: "page_did_not_load" });
    expect(await lookAtPage(world({ execFault: { timedOut: true } }).input())).toEqual({ ok: false, reason: "time_limit" });
    // Bytes that are not a JPEG are no picture.
    expect(await lookAtPage(world({ shot: new Uint8Array([1, 2, 3, 4]) }).input())).toEqual({ ok: false, reason: "page_did_not_load" });
    // Too little time left for the container and the clean-up.
    expect(await lookAtPage(world().input({ budgetMs: 5_000 }))).toEqual({ ok: false, reason: "time_limit" });
  });

  it("looks at the repository the recipe names when the workspace holds several, and at none when the name is none of them", async () => {
    const two = [{ repositoryId: "api", directory: "/work/api", baseCommitSha: "2".repeat(40) }, { repositoryId: "demo", directory: "/work/repo/demo", baseCommitSha: "1".repeat(40) }];
    const named = world();
    expect(await lookAtPage(named.input({ repositories: two, recipe: { ...RECIPE, repository: "demo" } }))).toMatchObject({ ok: true });
    expect(named.execs).toHaveLength(1);
    const wrong = world();
    expect(await lookAtPage(wrong.input({ repositories: two, recipe: { ...RECIPE, repository: "web" } }))).toEqual({ ok: false, reason: "unavailable" });
    expect(wrong.execs).toEqual([]);
  });

  it("is unavailable, and starts nothing, outside the task sandbox, without the executor image, for a sign-in or a video recipe, for several repositories, or for a path that is not on the app's own origin", async () => {
    const cases: Array<Partial<LookAtPageInput>> = [
      { runners: { kind: "local", runProjectCommand: async () => { throw new Error("must not run"); } } as never }, { sandboxName: undefined }, { executorImage: undefined }, { docker: undefined },
      { recipe: { ...RECIPE, signIn: { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#go", successPath: "/home", credentialRef: "be-demo-signin" } } },
      { recipe: { ...RECIPE, video: { fixtureDataOnly: true } } },
      { repositories: [{ repositoryId: "a", directory: "/work/a" }, { repositoryId: "b", directory: "/work/b" }] },
      { route: "https://example.test/" }, { route: "/a?b=1" }, { route: "/../etc" }, { route: "checkout" },
    ];
    for (const extra of cases) {
      const w = world();
      expect(await lookAtPage(w.input(extra))).toEqual({ ok: false, reason: "unavailable" });
      expect(w.log.filter((entry) => entry.startsWith("app:"))).toEqual([]);
      expect(w.execs).toEqual([]);
    }
  });

  it("does not absorb a stop that could not be confirmed", async () => {
    const { RunnerKillUnconfirmedError } = await import("../../packages/worker/src/collected-process.js");
    const w = world({ stopError: new RunnerKillUnconfirmedError({ kind: "devcontainer" }) });
    await expect(lookAtPage(w.input())).rejects.toBeInstanceOf(RunnerKillUnconfirmedError);
  });
});

describe("the look_at_page tool", () => {
  const base = world().input();
  const { recipe: _recipe, route: _route, budgetMs: _budget, signal: _signal, ...rest } = base;
  void _recipe; void _route; void _budget; void _signal;
  const make = (look: (input: LookAtPageInput) => Promise<LookAtPageResult>, extra: { signal?: AbortSignal } = {}) => createLookAtPageTool({ recipe: RECIPE, base: rest, signal: extra.signal ?? new AbortController().signal, budgetMs: () => 90_000, look });
  const call = (made: ReturnType<typeof make>, route: unknown) => (made.tool.execute as unknown as (id: string, parameters: unknown) => Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }>)("call-1", { route });

  it("gives the model the picture and the console error count, and nothing else of the page", async () => {
    const seen: LookAtPageInput[] = [];
    const made = make(async (input) => { seen.push(input); return { ok: true, jpeg: jpeg("z"), consoleErrors: 1 }; });
    const reply = await call(made, "/checkout");
    expect(reply.content).toEqual([{ type: "text", text: "Picture of /checkout on your current code. The page printed 1 console error." }, { type: "image", data: Buffer.from(jpeg("z")).toString("base64"), mimeType: "image/jpeg" }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ route: "/checkout", recipe: RECIPE, budgetMs: 90_000, sandboxName: SANDBOX });
    expect(made.looks()).toBe(1);
  });

  it("refuses a path that is not on the app's own origin without starting anything, and does not count it", async () => {
    let calls = 0;
    const made = make(async () => { calls += 1; return { ok: true, jpeg: jpeg("z"), consoleErrors: 0 }; });
    for (const route of ["https://example.test/", "/a?b=1", "/a/../b", "", 5, undefined, "/" + "x".repeat(90)]) expect((await call(made, route)).content).toEqual([{ type: "text", text: LOOK_AT_PAGE_WORDS.badRoute }]);
    expect(calls).toBe(0);
    expect(made.looks()).toBe(0);
  });

  it(`allows at most ${String(LOOK_AT_PAGE_CALLS_MAX)} looks per run, counts a look that failed, and says why in fixed words`, async () => {
    let calls = 0;
    const made = make(async () => { calls += 1; return { ok: false, reason: "app_did_not_start" }; });
    for (let index = 0; index < LOOK_AT_PAGE_CALLS_MAX; index += 1) expect((await call(made, "/checkout")).content).toEqual([{ type: "text", text: LOOK_AT_PAGE_WORDS.app_did_not_start }]);
    expect((await call(made, "/checkout")).content).toEqual([{ type: "text", text: LOOK_AT_PAGE_WORDS.limit }]);
    expect(calls).toBe(LOOK_AT_PAGE_CALLS_MAX);
  });

  it("does not look once the run is being stopped", async () => {
    const stop = new AbortController();
    let calls = 0;
    const made = make(async () => { calls += 1; return { ok: true, jpeg: jpeg("z"), consoleErrors: 0 }; }, { signal: stop.signal });
    stop.abort();
    expect((await call(made, "/checkout")).content).toEqual([{ type: "text", text: LOOK_AT_PAGE_WORDS.stopped }]);
    expect(calls).toBe(0);
  });
});

describe("the look tool's place in a message with other tool calls", () => {
  it("is a sequential tool (Pi then runs every call of its message one after another), and is not offered at all to a run with no recipe", async () => {
    const { lookAtPageToolFor } = await import("../../packages/worker/src/browser-look-tool.js");
    const run = { repositories: [], rootPath: "/work", runners: {} as never, sandboxName: undefined, dependencies: {}, fallbackDocker: undefined, signal: new AbortController().signal, budgetMs: () => 1000, note: () => undefined };
    const offered = lookAtPageToolFor({ workflowMode: "IMPLEMENT", evidenceCapture: true, browserEvidence: RECIPE }, run);
    expect(offered?.tool.executionMode).toBe("sequential");
    // No recipe (or no capture flag): nothing is offered, so nothing about the session's tools changes.
    expect(lookAtPageToolFor({ workflowMode: "IMPLEMENT" }, run)).toBeUndefined();
    expect(lookAtPageToolFor({ workflowMode: "IMPLEMENT", evidenceCapture: true }, run)).toBeUndefined();
  });
});
