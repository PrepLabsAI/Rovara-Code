// "Files that change" on the plan approval card: only the places the plan works in, once each, in one path form. The plan document has no field that names them, so they are read from the claims (and the code they cite),
// the ordered work items and the sentences that do not say a place stays as it is; `notChanging`, installed folders and website addresses are left out. The tier keeps its wide reading.
import { describe, expect, it } from "vitest";
import { PlanDocumentSchema, type PlanDocument } from "@agentx/contracts";
import { planChangedFiles, tidyFilePaths } from "../../packages/broker/src/core/decisions/plan-facts.js";
import { planChangeFilesOf, planFactsOf, planRiskOf } from "../../packages/broker/src/core/decisions/plan-risk.js";
import { cardOfItem, detailsOfItem, type DecisionItem } from "../../packages/broker/src/core/decisions/project.js";
import { planDocument } from "../support/plan-documents.js";

const TASK = "11111111-1111-4111-8111-111111111111";
const work = (id: string, title: string, description: string) => ({ id: `0000000${id}-0000-4000-8000-000000000000`, title, description, repository: "api-service", dependsOn: [] as string[] });
const proved = { proposed: [{ id: "unit", label: "Unit tests", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], proves: { unit: ["1", "2"] } };
const evidence = (path: string) => ({ kind: "code" as const, path, startLine: 1, endLine: 5 });

/** The plan from the bug report: code cited as proof from an installed package, the same files named with and without their repo folder, and files the plan says stay as they are. */
const reported = (): PlanDocument => planDocument({
  claims: [
    { id: "1", text: "GET /health answers 200 with the version.", evidence: [evidence("repo/api-service/src/app.ts"), evidence("repo/api-service/node_modules/@acme/shared/src/index.d.ts")] },
    { id: "2", text: "The health route has a test.", evidence: [evidence("repo/api-service/src/app.test.ts")] },
  ],
  notChanging: ["server.ts and package.json are unchanged.", "The shared package stays as it is."],
  risks: ["A change to server.ts would restart the process."],
  workBreakdown: { schemaVersion: 1, taskId: TASK, version: 1, items: [work("1", "Add the route", "Add GET /health to src/app.ts."), work("2", "Test it", "Cover it in src/app.test.ts, leaving server.ts alone.")] },
});

describe("the files a plan changes", () => {
  it("lists the files the plan works in once each, in one path form, with no installed code, no cited-as-proof package file and nothing the plan says stays as it is", () => {
    expect(planChangedFiles(reported())).toEqual(["src/app.ts", "src/app.test.ts"]);
  });

  it("the tier reads the same list as the card: a path the plan only keeps (notChanging, cited as proof) no longer counts", () => {
    const facts = planFactsOf({ format: "structured", artifact: {} as never, plan: reported(), markdown: "" });
    expect(facts.files).toEqual(planChangedFiles(reported()));
    const keeps = planDocument({ claims: [{ id: "1", text: "Retry in src/retry.ts.", evidence: [evidence("src/retry.ts")] }, { id: "2", text: "Never twice." }], notChanging: ["infra/iam/policy.tf is unchanged."], checks: proved });
    const kept = planFactsOf({ format: "structured", artifact: {} as never, plan: keeps, markdown: "" });
    expect(kept.files).toEqual(["src/retry.ts"]);
    expect(planRiskOf(kept, 1)).toBe("low");
    const changed = planFactsOf({ format: "structured", artifact: {} as never, plan: { ...keeps, filesChanged: ["src/retry.ts", "infra/iam/policy.tf"] }, markdown: "" });
    expect(changed.files).toEqual(["src/retry.ts", "infra/iam/policy.tf"]);
    expect(planRiskOf(changed, 1)).toBe("high");
  });

  it("lists exactly what the planner names in filesChanged (tidied), and falls back to the reading when it is absent or empty", () => {
    const named = { ...reported(), filesChanged: ["./src/app.ts", "repo/api-service/src/app.ts", "src/health.ts", "node_modules/x/index.js"] };
    expect(planChangedFiles(named)).toEqual(["src/app.ts", "src/health.ts"]);
    expect(planChangedFiles({ ...reported(), filesChanged: [] })).toEqual(planChangedFiles(reported()));
    expect(planFactsOf({ format: "structured", artifact: {} as never, plan: named, markdown: "" }).files).toEqual(["src/app.ts", "src/health.ts"]);
  });

  it("keeps each file's repo folder when the plan works in more than one repository, and names a file once", () => {
    const plan = planDocument({ claims: [{ id: "1", text: "Both services retry.", evidence: [evidence("repo/billing/src/retry.ts"), evidence("repo/orders/src/retry.ts")] }, { id: "2", text: "billing's src/retry.ts has a test in repo/billing/src/retry.test.ts." }] });
    expect(planChangedFiles(plan)).toEqual(["repo/billing/src/retry.ts", "repo/orders/src/retry.ts", "repo/billing/src/retry.test.ts"]);
  });

  it("leaves out a website address the plan quotes, and a bare file name another entry names with its folders", () => {
    expect(tidyFilePaths(["docs.aws.amazon.com/iam/latest/UserGuide/reference.html", "./src/app.ts", "app.ts", "src/app.ts", "dist/app.js"])).toEqual(["src/app.ts"]);
  });

  it("lists what a Markdown plan names, tidied; a plan that cannot be read lists nothing", () => {
    expect(planChangeFilesOf({ format: "markdown", artifact: {} as never, markdown: "Change src/health.ts. Also src/health.ts again, and ./server.ts" } as never)).toEqual(["src/health.ts", "server.ts"]);
    expect(planChangeFilesOf(undefined)).toEqual([]);
  });
});

describe("a plan that changes one file and keeps the rest as it is", () => {
  const readme = (over: Partial<PlanDocument>): PlanDocument => planDocument({
    claims: [{ id: "1", text: "README.md ends with the line 'Prod check 1203.' and nothing else in it changes." }, { id: "2", text: "No other file changes." }],
    notChanging: ["Every other file stays as it is."],
    ...over,
  });

  it("counts the file the plan changes even when its sentence also keeps another file as it is", () => {
    const plan = readme({ workBreakdown: { schemaVersion: 1, taskId: TASK, version: 1, items: [work("1", "Add the line", "Append the line to README.md and leave package.json unchanged.")] } });
    expect(planChangedFiles(plan)).toEqual(["README.md"]);
  });

  it("counts a file the plan changes although notChanging names it too (the rest of the file stays as it is)", () => {
    const plan = readme({
      notChanging: ["The rest of README.md stays as is.", "package.json is unchanged."],
      workBreakdown: { schemaVersion: 1, taskId: TASK, version: 1, items: [work("1", "Add the line", "Append the line to README.md.")] },
    });
    expect(planChangedFiles(plan)).toEqual(["README.md"]);
    expect(planFactsOf({ format: "structured", artifact: {} as never, plan, markdown: "" }).files).toEqual(["README.md"]);
  });

  it("still drops a file that only the stays-as-is sentence or notChanging names, and a file that is only cited", () => {
    const plan = readme({
      claims: [{ id: "1", text: "src/app.ts and package.json are unchanged.", evidence: [evidence("package.json")] }, { id: "2", text: "Append the line to README.md, while server.ts stays as it is." }],
      notChanging: ["package.json is unchanged."],
    });
    expect(planChangedFiles(plan)).toEqual(["README.md"]);
  });

  it("never counts a file the plan keeps: a whole-file notChanging entry wins, a turned-down change word changes nothing, and '..., which stays unchanged' keeps the file before it", () => {
    const keeps = readme({
      claims: [{ id: "1", text: "Add the route to src/app.ts." }, { id: "2", text: "Don't edit package.json." }],
      notChanging: ["package.json is unchanged.", "config/prod.json stays as it is."],
      workBreakdown: { schemaVersion: 1, taskId: TASK, version: 1, items: [work("1", "Test it", "Add a test in src/app.test.ts for src/server.ts, which stays unchanged."), work("2", "Config", "Never modify config/prod.json; update docs/usage.md.")] },
    });
    expect([...planChangedFiles(keeps)].sort()).toEqual(["docs/usage.md", "src/app.test.ts", "src/app.ts"]);
    expect(planChangedFiles(keeps)).not.toContain("package.json");
    expect(planChangedFiles(keeps)).not.toContain("src/server.ts");
    expect(planChangedFiles(keeps)).not.toContain("config/prod.json");
    expect(planChangedFiles(planDocument({ claims: [{ id: "1", text: "Don't edit package.json; add the route to src/app.ts." }], notChanging: [] }))).toEqual(["src/app.ts"]);
    expect(planChangedFiles(planDocument({ claims: [{ id: "1", text: "Add the route to src/app.ts." }, { id: "2", text: "server.ts stays as it is, and no edits to package.json." }], notChanging: ["The rest of package.json stays as is."] }))).toEqual(["src/app.ts"]);
  });

  it("a plan that names no file at all is zero, and the design card leaves the row out instead of saying 'No files named yet'", () => {
    expect(planChangedFiles(planDocument({ claims: [{ id: "1", text: "Nothing to do." }], notChanging: [] }))).toEqual([]);
    const design = (files: string[]): DecisionItem => ({ kind: "approve_design", subjectId: "t1", project: "p", title: "Design", createdAt: "2026-11-06T10:00:00.000Z", contentVersion: "v1", openPath: "/app/projects/p", files } as unknown as DecisionItem);
    const chip = (value: DecisionItem) => cardOfItem(value)!.card.evidence.find((entry) => entry.label === "Files named")?.value;
    expect(chip(design([]))).toBeUndefined();
    expect(cardOfItem(design([]))!.card.evidence.map((entry) => entry.value)).not.toContain("No files named yet");
    expect(chip(design(["README.md"]))).toBe("1 file");
    expect(chip(design(["README.md", "docs/a.md"]))).toBe("2 files");
    // The same when the design went through review: the review's own rows stay, the empty files row is not one of them.
    const reviewed = (files: string[]): DecisionItem => ({ ...design(files), review: { reasons: [], touches: [], reviewers: { planned: 2, verified: 2 }, blockers: [], majors: 0, disagreements: [] } } as unknown as DecisionItem);
    expect(cardOfItem(reviewed([]))!.card.evidence.map((entry) => entry.label)).toEqual(["Reviewers", "Open blockers", "Disagreements"]);
    expect(cardOfItem(reviewed(["README.md"]))!.card.evidence.map((entry) => entry.label)).toEqual(["Reviewers", "Open blockers", "Disagreements", "Files named"]);
  });
});

describe("the plan card's list and count", () => {
  const item = (over: Partial<Extract<DecisionItem, { kind: "approve_plan" }>>): DecisionItem => ({
    kind: "approve_plan", subjectId: "t1", project: "p", title: "Health route", createdAt: "2026-11-06T10:00:00.000Z", contentVersion: "v1", openPath: "/app/projects/p", path: "quick",
    files: ["src/app.ts", "src/app.test.ts", "server.ts", "package.json"], claims: 2, untestedClaims: 0, ...over,
  });

  it("counts and lists the files the plan changes, while the tier still reads the wide list", () => {
    const wide = item({});
    const narrow = item({ changeFiles: ["src/app.ts", "src/app.test.ts"] });
    const chip = (value: DecisionItem) => cardOfItem(value)!.card.evidence.find((entry) => entry.label === "Files")!.value;
    expect(chip(wide)).toBe("4 files");
    expect(chip(narrow)).toBe("2 files");
    const card = cardOfItem(narrow)!.card;
    expect(detailsOfItem(narrow, card)[0]).toEqual({ title: "Files that change", lines: ["src/app.ts", "src/app.test.ts"] });
    expect(cardOfItem(narrow)!.card.risk).toBe(cardOfItem(wide)!.card.risk);
  });
});

describe("filesChanged in the plan document", () => {
  it("is optional for the reader: a plan with it and a plan without it both read", () => {
    const base = planDocument();
    expect(PlanDocumentSchema.safeParse(base).success).toBe(true);
    const withFiles = PlanDocumentSchema.safeParse({ ...base, filesChanged: ["src/retry.ts"] });
    expect(withFiles.success).toBe(true);
    expect(PlanDocumentSchema.safeParse({ ...base, filesChanged: Array.from({ length: 51 }, (_, n) => `src/f${String(n)}.ts`) }).success).toBe(false);
    expect(PlanDocumentSchema.safeParse({ ...base, filesChanged: [""] }).success).toBe(false);
  });
});
