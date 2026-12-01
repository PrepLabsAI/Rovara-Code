// #1702, #1703: `rovara project merge-rules <project>` and `rovara project merge-rules set <project>` against a scripted broker:
// what is sent, what is printed and asked, local guards, non-TTY refusal, and server refusals in their own words.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODE_SETTINGS_STALE_MESSAGE, CodeSettingsBodySchema, DEFAULT_CODE_SETTINGS, type CodeSettings,
} from "@agentx/contracts";
import { NOT_A_PROJECT_ADMIN } from "../../packages/broker/src/aws/project-code-settings.js";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { createCliProgram, executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4413";
const ISSUER = `${ORIGIN}/v1/auth`;
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

type Call = { method: string; path: string; body: Record<string, unknown> | undefined; authorization: string | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

interface CliHarnessOptions {
  current?: CodeSettings;
  script?: (call: Call, calls: Call[]) => Reply | undefined;
  answers?: boolean[];
  useConfirm?: boolean;
  stdin?: PassThrough & { isTTY?: boolean };
  signedIn?: boolean;
}

function makeInput(tty: boolean, answer?: string): PassThrough & { isTTY?: boolean } {
  const stream: PassThrough & { isTTY?: boolean } = new PassThrough();
  if (tty) stream.isTTY = true;
  if (answer !== undefined) stream.end(answer);
  return stream;
}

async function cli(options: CliHarnessOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), "rovara-merge-rules-"));
  dirs.push(home);
  const tokenStore = new InMemoryTokenStore();
  if (options.signedIn !== false) {
    await saveDeveloperEnvironment(home, "laptop", entry);
    await tokenStore.set(developerTokenKey(ISSUER), {
      accessToken: "person-token",
      refreshToken: `agxr_${"a".repeat(43)}`,
      expiresAt: Date.now() + 3_600_000,
    });
  }
  const current: CodeSettings = options.current ?? { ...DEFAULT_CODE_SETTINGS };
  const answers = [...(options.answers ?? [])];
  const out: string[] = [], err: string[] = [], calls: Call[] = [], asked: string[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
    const call: Call = { method: init?.method ?? "GET", path: target.pathname, body, authorization };
    calls.push(call);
    const scripted = options.script?.(call, calls);
    let reply: Reply;
    if (scripted !== undefined) {
      reply = scripted;
    } else if (call.method === "GET" && call.path === "/v1/dev/client/projects/alpha/code-settings") {
      reply = { body: { settings: current } };
    } else if (call.method === "PUT" && call.path === "/v1/dev/client/projects/alpha/code-settings") {
      const parsed = CodeSettingsBodySchema.parse(call.body);
      const next: CodeSettings = {
        allowSelfApproval: parsed.allowSelfApproval ?? current.allowSelfApproval,
        mergeMethod: parsed.mergeMethod ?? current.mergeMethod,
        codeReviewers: parsed.codeReviewers ?? current.codeReviewers,
        ...(parsed.keepUpToDate === undefined ? (current.keepUpToDate === undefined ? {} : { keepUpToDate: current.keepUpToDate }) : { keepUpToDate: parsed.keepUpToDate }),
        revision: current.revision + 1,
      };
      reply = { body: { settings: next } };
    } else {
      reply = { status: 404, body: { error: { code: "NOT_FOUND", message: "project not found" } } };
    }
    return new Response(JSON.stringify({ ...reply.body, requestId: `req-${calls.length}` }), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  const confirm = async (question: string) => { asked.push(question); return answers.shift() ?? false; };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], {
    fetchImplementation,
    tokenStore,
    environments: { home },
    ...(options.useConfirm === false ? {} : { confirm }),
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
  });
  const puts = () => calls.filter((call) => call.method === "PUT");
  return { run, text: () => out.join(""), errors: () => err.join(""), calls, puts, asked };
}

describe("rovara project merge-rules <project> (#1702)", () => {
  it("shows defaults for a project that was never changed", async () => {
    const h = await cli();
    expect(await h.run(["project", "merge-rules", "alpha"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{
      method: "GET",
      path: "/v1/dev/client/projects/alpha/code-settings",
      body: undefined,
      authorization: "Bearer person-token",
    }]);
    expect(h.text()).toBe([
      "Merge rules for alpha (revision 0):",
      "  Merge method: squash",
      "  Code reviewers: none",
      "  Self-approval: no",
      // PR-SYNC-3 step 4: the golden of this cell ("defaults for a project that was never changed") gains one line, the new setting at its default; the first four lines are unchanged.
      "  Keep pull requests up to date: when needed",
      "",
    ].join("\n"));
  });

  it("shows populated reviewers, merge method, self-approval yes, and revision", async () => {
    const h = await cli({
      current: { allowSelfApproval: true, mergeMethod: "merge", codeReviewers: ["octo-org/core", "alice"], revision: 4 },
    });
    expect(await h.run(["project", "merge-rules", "alpha"]), h.errors()).toBe(0);
    expect(h.text()).toBe([
      "Merge rules for alpha (revision 4):",
      "  Merge method: merge",
      "  Code reviewers: octo-org/core, alice",
      "  Self-approval: yes",
      // PR-SYNC-3 step 4: this cell ("populated reviewers ...") gains the same one line, at its default (the saved settings carry no value).
      "  Keep pull requests up to date: when needed",
      "",
    ].join("\n"));
  });

  it("--json prints the route's answer as is (accepting the broker's requestId envelope)", async () => {
    const settings: CodeSettings = { allowSelfApproval: false, mergeMethod: "merge", codeReviewers: ["octo-org/core"], revision: 2 };
    const h = await cli({ current: settings });
    expect(await h.run(["--json", "project", "merge-rules", "alpha"]), h.errors()).toBe(0);
    expect(JSON.parse(h.text())).toEqual({
      ok: true,
      data: { env: "laptop", url: ORIGIN, settings },
    });
  });

  it("prints a server refusal in its own words and exits non-zero", async () => {
    const missing = await cli();
    expect(await missing.run(["project", "merge-rules", "unknown-proj"])).toBe(4);
    expect(missing.errors()).toBe("project not found\n");

    const unreadable = await cli({
      script: () => ({ status: 503, body: { error: { code: "RUNTIME_UNAVAILABLE", message: "the project's merge rules could not be read" } } }),
    });
    expect(await unreadable.run(["project", "merge-rules", "alpha"])).toBe(6);
    expect(unreadable.errors()).toBe("the project's merge rules could not be read\n");
  });

  it("refuses an invalid project name locally before any HTTP call", async () => {
    const h = await cli();
    expect(await h.run(["project", "merge-rules", "Bad_Name"])).not.toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.errors()).toContain("is not a project name");
  });

  it("requires a rovara login sign-in before any HTTP call", async () => {
    const h = await cli({ signedIn: false });
    expect(await h.run(["project", "merge-rules", "alpha"])).not.toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.errors()).toContain("login");
  });
});

describe("rovara project merge-rules set <project> (#1703)", () => {
  it("changes --merge-method: reads current rules, prints before -> after, asks, and sends only the changed field", async () => {
    const h = await cli({
      current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: ["octo-org/core"], revision: 3 },
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This changes merge rules for alpha (revision 3):");
    expect(h.errors()).toContain("  Merge method: squash -> merge");
    expect(h.asked).toEqual(["Apply this change?"]);
    expect(h.puts()).toHaveLength(1);
    const putBody = h.puts()[0]!.body!;
    expect(CodeSettingsBodySchema.safeParse(putBody).success).toBe(true);
    expect(Object.keys(putBody).sort()).toEqual(["expectedRevision", "mergeMethod", "requestId"]);
    expect(putBody.expectedRevision).toBe(3);
    expect(putBody.mergeMethod).toBe("merge");
    expect(h.text()).toBe([
      "Updated merge rules for alpha (revision 4):",
      "  Merge method: merge",
      "  Code reviewers: octo-org/core",
      "  Self-approval: no",
      // PR-SYNC-3 step 4: this cell ("changes --merge-method ...") gains the same one line, at its default; the PUT body is unchanged (only mergeMethod).
      "  Keep pull requests up to date: when needed",
      "",
    ].join("\n"));
  });

  it("adds one or more reviewers with repeatable --add-reviewer and preserves existing reviewers", async () => {
    const h = await cli({
      current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: ["octo-org/core"], revision: 1 },
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--add-reviewer", "octo-org/sec", "--add-reviewer", "alice"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("  Code reviewers: octo-org/core -> octo-org/core, octo-org/sec, alice");
    const putBody = h.puts()[0]!.body!;
    expect(CodeSettingsBodySchema.safeParse(putBody).success).toBe(true);
    expect(Object.keys(putBody).sort()).toEqual(["codeReviewers", "expectedRevision", "requestId"]);
    expect(putBody.expectedRevision).toBe(1);
    expect(putBody.codeReviewers).toEqual(["octo-org/core", "octo-org/sec", "alice"]);
    expect(h.text()).toContain("  Code reviewers: octo-org/core, octo-org/sec, alice");
  });

  it("turns --self-approval off when currently yes, sending only allowSelfApproval: false", async () => {
    const h = await cli({
      current: { allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 2 },
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--self-approval", "off"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("  Self-approval: yes -> no");
    const putBody = h.puts()[0]!.body!;
    expect(CodeSettingsBodySchema.safeParse(putBody).success).toBe(true);
    expect(Object.keys(putBody).sort()).toEqual(["allowSelfApproval", "expectedRevision", "requestId"]);
    expect(putBody.allowSelfApproval).toBe(false);
    expect(h.text()).toContain("  Self-approval: no");
  });

  it("PR-SYNC-3: --keep-up-to-date never tightens the setting, sending only keepUpToDate, and says so before and after", async () => {
    const h = await cli({
      current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], revision: 2 },
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--keep-up-to-date", "never"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("  Keep pull requests up to date: when needed -> never (you update branches on GitHub)");
    const putBody = h.puts()[0]!.body!;
    expect(CodeSettingsBodySchema.safeParse(putBody).success).toBe(true);
    expect(Object.keys(putBody).sort()).toEqual(["expectedRevision", "keepUpToDate", "requestId"]);
    expect(putBody.keepUpToDate).toBe("never");
    expect(h.text()).toContain("  Keep pull requests up to date: never (you update branches on GitHub)");
  });

  it("PR-SYNC-3: --keep-up-to-date never on a project that already has it changes nothing; any other value is refused with the website rule", async () => {
    const already = await cli({ current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], keepUpToDate: "never", revision: 3 } });
    expect(await already.run(["project", "merge-rules", "set", "alpha", "--keep-up-to-date", "never"]), already.errors()).toBe(0);
    expect(already.puts()).toHaveLength(0);
    expect(already.text()).toContain("already match those settings; nothing changed");
    for (const value of ["when-needed", "when_needed", "always"]) {
      const refused = await cli({ current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], keepUpToDate: "never", revision: 3 } });
      expect(await refused.run(["project", "merge-rules", "set", "alpha", "--keep-up-to-date", value])).not.toBe(0);
      expect(refused.errors()).toContain("--keep-up-to-date");
      expect(refused.errors()).toContain("Rovara website");
      expect(refused.calls).toHaveLength(0);
    }
  });

  it("combines all three flags in one PUT and omits unchanged fields", async () => {
    const allThree = await cli({
      current: { allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 0 },
      answers: [true],
    });
    expect(await allThree.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge", "--add-reviewer", "alice", "--self-approval", "off"]), allThree.errors()).toBe(0);
    expect(allThree.errors()).toContain("  Merge method: squash -> merge");
    expect(allThree.errors()).toContain("  Code reviewers: none -> alice");
    expect(allThree.errors()).toContain("  Self-approval: yes -> no");
    const body = allThree.puts()[0]!.body!;
    expect(Object.keys(body).sort()).toEqual(["allowSelfApproval", "codeReviewers", "expectedRevision", "mergeMethod", "requestId"]);
    expect(body).toMatchObject({ expectedRevision: 0, mergeMethod: "merge", codeReviewers: ["alice"], allowSelfApproval: false });

    const partialNoOp = await cli({
      current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], revision: 5 },
      answers: [true],
    });
    expect(await partialNoOp.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge", "--self-approval", "off"]), partialNoOp.errors()).toBe(0);
    expect(Object.keys(partialNoOp.puts()[0]!.body!).sort()).toEqual(["expectedRevision", "mergeMethod", "requestId"]);
  });

  it("makes no PUT and asks nothing when the requested rules already match", async () => {
    const h = await cli({
      current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], revision: 0 },
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--merge-method", "squash", "--self-approval", "off"]), h.errors()).toBe(0);
    expect(h.puts()).toEqual([]);
    expect(h.asked).toEqual([]);
    expect(h.text()).toBe("Merge rules for alpha already match those settings; nothing changed.\n");
  });

  it("refuses a duplicate reviewer in flags locally before any HTTP call (case-insensitive)", async () => {
    for (const args of [
      ["--add-reviewer", "alice", "--add-reviewer", "alice"],
      ["--add-reviewer", "octo-org/core", "--add-reviewer", "OCTO-ORG/core"],
    ]) {
      const h = await cli({ answers: [true] });
      expect(await h.run(["project", "merge-rules", "set", "alpha", ...args])).not.toBe(0);
      expect(h.calls).toEqual([]);
      expect(h.errors()).toContain("named twice");
    }
  });

  it("refuses a reviewer already in existing reviewers locally without calling PUT (case-insensitive)", async () => {
    for (const candidate of ["octo-org/core", "OCTO-ORG/Core"]) {
      const h = await cli({
        current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: ["octo-org/core"], revision: 1 },
        answers: [true],
      });
      expect(await h.run(["project", "merge-rules", "set", "alpha", "--add-reviewer", candidate])).not.toBe(0);
      expect(h.calls).toHaveLength(1);
      expect(h.puts()).toEqual([]);
      expect(h.asked).toEqual([]);
      expect(h.errors()).toContain("already a required reviewer for alpha");
    }
  });

  it("refuses exceeding the maximum number of reviewers locally without calling PUT", async () => {
    const existing = Array.from({ length: 10 }, (_, i) => `reviewer-${i}`);
    const h = await cli({
      current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: existing, revision: 1 },
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--add-reviewer", "extra-one"])).not.toBe(0);
    expect(h.puts()).toEqual([]);
    expect(h.errors()).toContain("at most 10 required reviewers");
  });

  it("refuses missing flags, invalid --merge-method, invalid reviewer, and loosening/invalid --self-approval locally before any HTTP call", async () => {
    const missing = await cli({ answers: [true] });
    expect(await missing.run(["project", "merge-rules", "set", "alpha"])).not.toBe(0);
    expect(missing.calls).toEqual([]);
    expect(missing.errors()).toContain("give at least one change");

    const badMethod = await cli({ answers: [true] });
    expect(await badMethod.run(["project", "merge-rules", "set", "alpha", "--merge-method", "rebase"])).not.toBe(0);
    expect(badMethod.calls).toEqual([]);
    expect(badMethod.errors()).toContain("--merge-method must be squash or merge");

    const badReviewer = await cli({ answers: [true] });
    expect(await badReviewer.run(["project", "merge-rules", "set", "alpha", "--add-reviewer", "not valid!"])).not.toBe(0);
    expect(badReviewer.calls).toEqual([]);
    expect(badReviewer.errors()).toContain("not a valid reviewer name");

    for (const value of ["on", "ON", "true", "yes", "maybe"]) {
      const loosen = await cli({ answers: [true] });
      expect(await loosen.run(["project", "merge-rules", "set", "alpha", "--self-approval", value])).not.toBe(0);
      expect(loosen.calls).toEqual([]);
      expect(loosen.errors()).toContain("Rovara website");
    }

    const commanderErr: string[] = [];
    const program = createCliProgram();
    const setCommand = program.commands
      .find((command) => command.name() === "project")?.commands
      .find((command) => command.name() === "merge-rules")?.commands
      .find((command) => command.name() === "set");
    setCommand!.exitOverride().configureOutput({ writeErr: (text) => commanderErr.push(text) });
    expect(() => program.parse(["project", "merge-rules", "set", "alpha", "--remove-reviewer", "alice"], { from: "user" })).toThrow(/unknown option/u);
    expect(commanderErr.join("")).toContain("unknown option '--remove-reviewer'");
  });

  it("help text for set tells users to use the Rovara website for loosening", () => {
    const setCommand = createCliProgram().commands
      .find((command) => command.name() === "project")?.commands
      .find((command) => command.name() === "merge-rules")?.commands
      .find((command) => command.name() === "set");
    expect(setCommand).toBeDefined();
    const help = setCommand!.helpInformation();
    expect(help).toContain("Rovara website");
    expect(help).not.toContain("--remove-reviewer");
  });

  it("prints the server's stale revision words and stops without retrying", async () => {
    const h = await cli({
      current: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], revision: 1 },
      script: (call) => (call.method === "PUT"
        ? { status: 409, body: { error: { code: "CHANGE_STALE", message: CODE_SETTINGS_STALE_MESSAGE } } }
        : undefined),
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge"])).toBe(1);
    expect(h.errors()).toContain(CODE_SETTINGS_STALE_MESSAGE);
    expect(h.puts()).toHaveLength(1);
  });

  it("prints a non-admin refusal in the server's own words and exits non-zero", async () => {
    const h = await cli({
      script: (call) => (call.method === "PUT"
        ? { status: 403, body: { error: { code: "FORBIDDEN", message: NOT_A_PROJECT_ADMIN } } }
        : undefined),
      answers: [true],
    });
    expect(await h.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge"])).toBe(4);
    expect(h.errors()).toContain(NOT_A_PROJECT_ADMIN);
    expect(h.text()).toBe("");
  });

  it("declining the prompt changes nothing; --yes applies without asking; TTY prompt accepts y; non-TTY without --yes refuses", async () => {
    const declined = await cli({ answers: [false] });
    expect(await declined.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge"]), declined.errors()).toBe(0);
    expect(declined.puts()).toEqual([]);
    expect(declined.text()).toBe("Nothing changed.\n");

    const withYes = await cli({ useConfirm: false, stdin: makeInput(false) });
    expect(await withYes.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge", "--yes"]), withYes.errors()).toBe(0);
    expect(withYes.asked).toEqual([]);
    expect(withYes.puts()).toHaveLength(1);
    expect(withYes.errors()).toContain("  Merge method: squash -> merge");
    expect(withYes.text()).toContain("Updated merge rules for alpha (revision 1):");

    const ttyYes = await cli({ useConfirm: false, stdin: makeInput(true, "y\r") });
    expect(await ttyYes.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge"]), ttyYes.errors()).toBe(0);
    expect(ttyYes.errors()).toContain("Apply this change? [y/N]");
    expect(ttyYes.puts()).toHaveLength(1);

    const nonTty = await cli({ useConfirm: false, stdin: makeInput(false) });
    expect(await nonTty.run(["project", "merge-rules", "set", "alpha", "--merge-method", "merge"])).not.toBe(0);
    expect(nonTty.errors()).toContain("[CONFIRMATION_UNAVAILABLE]");
    expect(nonTty.errors()).toContain("--yes");
    expect(nonTty.calls).toEqual([]);
  });

  it("--json prints the route's answer after the change", async () => {
    const h = await cli({
      current: { allowSelfApproval: true, mergeMethod: "squash", codeReviewers: ["octo-org/core"], revision: 2 },
      useConfirm: false,
      stdin: makeInput(false),
    });
    expect(await h.run(["--json", "project", "merge-rules", "set", "alpha", "--merge-method", "merge", "--add-reviewer", "alice", "--self-approval", "off", "--yes"]), h.errors()).toBe(0);
    expect(JSON.parse(h.text())).toEqual({
      ok: true,
      data: {
        env: "laptop",
        url: ORIGIN,
        applied: true,
        settings: {
          allowSelfApproval: false,
          mergeMethod: "merge",
          codeReviewers: ["octo-org/core", "alice"],
          revision: 3,
        },
      },
    });
  });
});
