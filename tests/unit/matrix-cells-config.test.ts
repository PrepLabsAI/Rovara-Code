// Matrix v0 (scripts/matrix/cells.ts and config.ts): the twelve cells are well formed and say nothing about the hidden side, and a config that is not exactly a beta config is refused before any request.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CELLS, cellProblems, selectCells } from "../../scripts/matrix/cells.js";
import { DEFAULT_TRIALS, configProblems, missingRepoKeys, parseMatrixConfig, splitNeedsProject } from "../../scripts/matrix/config.js";

describe("the cells", () => {
  it("are the twelve v0 cells, then W6 to W10, four more real-pull-request cells and the language column, with unique ids", () => {
    expect(CELLS).toHaveLength(23);
    expect(CELLS.slice(0, 12).map((cell) => cell.id)).toEqual(["W1", "W2", "W3", "W4", "W5", "D1", "S1", "S2", "S3", "S4", "S5", "S6"]);
    expect(CELLS.filter((cell) => cell.wave === "six_repo")).toHaveLength(6);
    expect(CELLS.filter((cell) => cell.wave === "real_pr").map((cell) => cell.id)).toEqual(["W10", "R1", "R2", "R3", "R4"]);
    expect(CELLS.filter((cell) => cell.wave === "language").map((cell) => cell.id)).toEqual(["L1", "L2"]);
    for (const id of ["W1", "W2", "W3", "W4", "W5", "W6", "W7", "W8", "W9", "W10"]) expect(CELLS.some((cell) => cell.id === id)).toBe(true);
    expect(new Set(CELLS.map((cell) => cell.id)).size).toBe(23);
    expect(CELLS.every((cell) => cell.source === "web")).toBe(true);
    // The two cells that plant a missing secret end correctly with a clear stop that names it; every other cell ends with a pull request.
    expect(CELLS.filter((cell) => cell.expected === "secret_stop").map((cell) => cell.id)).toEqual(["S3", "W7"]);
    expect(CELLS.filter((cell) => cell.expected === "pull_request")).toHaveLength(21);
  });

  it("pass the lint: no word that points at the hidden side, paths and ceilings set", () => {
    expect(cellProblems(CELLS)).toEqual([]);
  });

  it("are refused when their words leak: a hidden word, or the name of a hidden file", () => {
    const [first] = CELLS;
    expect(cellProblems([{ ...first!, instructions: "Make the hidden tests pass." }])).toEqual([`${first!.id}: its words point at the hidden side`]);
    expect(cellProblems([{ ...first!, instructions: "Fix slugify_cases.json" }], ["slugify_cases.json"])).toEqual([`${first!.id}: its words hold the name of a hidden test or file`]);
    expect(cellProblems([first!, first!])).toContain(`${first!.id}: the id is used twice`);
    expect(cellProblems([{ ...first!, allowedPaths: [] }])).toContain(`${first!.id}: it names no allowed path`);
    expect(cellProblems([{ ...first!, costCeilingUsd: 0 }])[0]).toContain("must be positive");
  });

  it("name the interface a test will call (never the test): each code cell's words state a function or a route", () => {
    for (const id of ["W1", "W2", "W3", "W4", "S2", ...CELLS.slice(12).map((cell) => cell.id)]) expect(CELLS.find((cell) => cell.id === id)!.instructions).toMatch(/`[^`]+`/u);
  });

  it("give the follow-up cell a second request, and nothing else has one", () => {
    expect(CELLS.filter((cell) => cell.followUp !== undefined).map((cell) => cell.id)).toEqual(["W9"]);
    expect(cellProblems([{ ...CELLS.find((cell) => cell.id === "W9")!, followUp: "Now make the hidden tests pass." }])).toEqual(["W9: its words point at the hidden side"]);
  });

  it("key the new cells to the fixture repos the plan names: W6 on its own page fixture, W7 on needs-secret, W8 on the database app, W10 and R1 to R4 on vendored public projects", () => {
    const repoOf = (id: string): string => CELLS.find((cell) => cell.id === id)!.repo;
    expect([repoOf("W6"), repoOf("W7"), repoOf("W8"), repoOf("W9")]).toEqual(["orders-ui", "needs-secret", "db-app", "node-small"]);
    expect(CELLS.filter((cell) => cell.wave === "real_pr").every((cell) => cell.repo.startsWith("rp-"))).toBe(true);
    expect(CELLS.filter((cell) => cell.unverifiable === true).map((cell) => cell.id)).toEqual(["S2", "S3", "W7", "W8"]);
  });

  it("select by id or by group, and refuse an unknown name", () => {
    expect(selectCells(CELLS, [])).toHaveLength(23);
    expect(selectCells(CELLS, ["W1", "S2"]).map((cell) => cell.id)).toEqual(["W1", "S2"]);
    expect(selectCells(CELLS, ["group:C"]).map((cell) => cell.id)).toEqual(["S2", "S3", "S6", "W6", "W7", "W8"]);
    expect(selectCells(CELLS, ["W1", "group:A"]).filter((cell) => cell.id === "W1")).toHaveLength(1);
    expect(() => selectCells(CELLS, ["W99"])).toThrow("no cell or group is named W99");
  });
});

const validConfig = (): Record<string, unknown> => ({
  environment: "beta", betaHosts: ["app.beta.example.test"], prodHosts: ["app.prod.example.test"], apiUrl: "https://app.beta.example.test", webHost: "app.beta.example.test",
  bots: { owner: { tokenEnv: "MATRIX_OWNER_TOKEN" } }, projects: { "node-small": "matrix-node-small" },
  hidden: { repo: "hidden-org/matrix-hidden", tokenEnv: "MATRIX_HIDDEN_TOKEN" },
  fixtures: { tokenEnv: "MATRIX_FIXTURE_TOKEN", repos: { "node-small": { repo: "fixture-org/matrix-node-small", baseTag: "base-1" } } },
  pair: { codeShaParameter: "/example/code/beta", cloudStackName: "ExampleWeb" },
});

describe("the config locks", () => {
  it("accepts a beta config and fills the defaults", () => {
    expect(configProblems(validConfig())).toEqual([]);
    const config = parseMatrixConfig(JSON.stringify(validConfig()));
    expect(config).toMatchObject({ concurrency: 3, perBotCap: 3, trials: 3, budgetUsd: 30, sandbox: { dockerBin: "docker" }, hidden: { ref: "main" }, pair: { cloudOutputKey: "DeployedCloudSha" } });
  });

  it("refuses an environment that is not beta", () => {
    expect(configProblems({ ...validConfig(), environment: "prod" }).join(" ")).toContain('must be "beta"');
  });

  it("refuses an API address that is prod, not https, not in betaHosts, or carries a password", () => {
    expect(configProblems({ ...validConfig(), apiUrl: "https://app.prod.example.test" })).toContain("apiUrl points at app.prod.example.test, which is prod");
    expect(configProblems({ ...validConfig(), apiUrl: "http://app.beta.example.test" })).toContain("apiUrl must be https");
    expect(configProblems({ ...validConfig(), apiUrl: "https://elsewhere.example.test" })).toContain("apiUrl points at elsewhere.example.test, which is not in betaHosts");
    expect(configProblems({ ...validConfig(), apiUrl: "https://user:pw@app.beta.example.test" })).toContain("apiUrl must not carry a user name or password");
  });

  it("refuses a host that is on both lists", () => {
    expect(configProblems({ ...validConfig(), prodHosts: ["app.beta.example.test"] })).toContain("app.beta.example.test is a prod host and is in betaHosts");
  });

  it("refuses a secret reference left in the config, and a token name that is not a plain name, without repeating either", () => {
    const withReference = { ...validConfig(), bots: { owner: { tokenEnv: "{{resolve:secretsmanager:x:SecretString:y}}" } } };
    const problems = configProblems(withReference);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("names environment variables only");
    expect(problems[0]).not.toContain("secretsmanager");
    const loose = configProblems({ ...validConfig(), bots: { owner: { tokenEnv: "my token" } } }).join(" ");
    expect(loose).toContain("NAME of an environment variable");
    expect(loose).not.toContain("my token");
  });

  it("refuses a hidden repo in an organization that also holds fixture repos", () => {
    const same = { ...validConfig(), hidden: { repo: "Fixture-Org/matrix-hidden", tokenEnv: "MATRIX_HIDDEN_TOKEN" } };
    expect(configProblems(same).join(" ")).toContain("must live where the beta GitHub App is not installed");
  });

  it("refuses unknown settings: a setting that loosens a lock is refused, not ignored", () => {
    expect(configProblems({ ...validConfig(), allowProd: true }).join(" ")).toContain("allowProd");
  });

  it("is refused as a whole with sentences", () => {
    expect(() => parseMatrixConfig("{")).toThrow("not readable JSON");
    expect(() => parseMatrixConfig(JSON.stringify({ ...validConfig(), environment: "prod" }))).toThrow("the matrix config is refused");
  });

  it("names the repo keys the chosen cells need that the config does not map", () => {
    const config = parseMatrixConfig(JSON.stringify(validConfig()));
    expect(missingRepoKeys(config, ["node-small", "py-small", "py-small"])).toEqual(["py-small"]);
  });
});

describe("projects, projects that are not there yet, and trials", () => {
  const example = (): string => readFileSync("scripts/matrix/matrix-config.example.json", "utf8").replaceAll("<beta web host>", "app.beta.example.test").replaceAll("<prod web host>", "app.prod.example.test").replaceAll("<fixture-org>", "fixture-org")
    .replaceAll("<private-org>/<hidden-repo>", "hidden-org/matrix-hidden").replaceAll("<beta code-released parameter>", "/example/code/beta").replaceAll("<beta web stack>", "ExampleWeb");

  it("runs three trials of each cell unless told otherwise (the D1 gate reads a cell at three)", () => {
    expect(DEFAULT_TRIALS).toBe(3);
    expect(parseMatrixConfig(JSON.stringify(validConfig())).trials).toBe(3);
    expect(parseMatrixConfig(JSON.stringify({ ...validConfig(), trials: 1 })).trials).toBe(1);
  });

  it("the example config names the nine projects that exist on beta with the names beta gave them, and lists the eight that do not exist yet", () => {
    const config = parseMatrixConfig(example());
    expect(config.projects).toMatchObject({ "node-small": "fx-node-small-sylero", "py-small": "fx-py-small-3rijh0", "known-failing": "fx-known-failing-p0z7rs", "orders-web": "fx-orders-web-vi0icu", monorepo: "fx-monorepo-s7nhhk", "db-app": "fx-db-app-18l02o", "needs-secret": "fx-needs-secret-b32h4r", "ci-gated": "fx-ci-gated-dlii8y", "org-install": "fx-org-install-7rp6aa" });
    expect(Object.keys(config.projects)).toHaveLength(9);
    expect(config.needsProject).toHaveLength(8);
    expect(config.trials).toBe(3);
  });

  it("covers every cell's repo key: a project or a needs-project entry, so no cell is silently unmapped", () => {
    const config = parseMatrixConfig(example());
    expect(missingRepoKeys(config, CELLS.map((cell) => cell.repo))).toEqual([]);
    const { runnable, needsProject } = splitNeedsProject(config, CELLS);
    expect(runnable.map((cell) => cell.id).sort()).toEqual(["D1", "S1", "S2", "S3", "S4", "S5", "S6", "W1", "W2", "W3", "W4", "W5", "W7", "W8", "W9"]);
    expect(needsProject.map((cell) => cell.id).sort()).toEqual(["L1", "L2", "R1", "R2", "R3", "R4", "W10", "W6"]);
    expect(CELLS.slice(0, 12).every((cell) => runnable.includes(cell))).toBe(true);
  });

  it("does not call a key that is waiting for a project missing, and refuses a key that is both mapped and waiting", () => {
    const config = parseMatrixConfig(JSON.stringify({ ...validConfig(), needsProject: ["py-small"] }));
    expect(missingRepoKeys(config, ["node-small", "py-small", "go-small"])).toEqual(["go-small"]);
    expect(configProblems({ ...validConfig(), needsProject: ["node-small"] }).join(" ")).toContain("node-small is in both projects and needsProject");
  });
});

describe("every cell against the names the hidden repo really holds", () => {
  // Every file and folder name a built hidden repo carries (the layout in scripts/matrix/README.md, the runner folder, the overlay folder, a golden table and each cell id): none may appear in the words a cell gives the agent.
  // The breadth cells add: the shell and Java runners, a run.cjs for a package that is an ES module, the overlay folder, and the file name of each hidden test (kept flat, never a generic folder name like test or tests).
  const hiddenNames = ["cells", "files", "oracle.json", ".matrix", "golden.json", "run.js", "run.py", "run.sh", "run.cjs", "HiddenCheck.java", "overlay", "si_test.go", "camel_test.go", "test_rr.py", "test_ttl.py", "slugify.js", "chunk_hidden_test.go", ...CELLS.map((cell) => cell.id)];

  it("passes the leak lint for all the cells (a title that says \"files\" once failed W4)", () => {
    expect(CELLS).toHaveLength(23);
    expect(cellProblems(CELLS, hiddenNames)).toEqual([]);
    expect(cellProblems(CELLS, ["files"]).concat(cellProblems([{ ...CELLS.find((cell) => cell.id === "W4")!, title: "Feature across several files, with plan approval" }], ["files"]))).toEqual(["W4: its words hold the name of a hidden test or file"]);
  });

  it("names each fixture repo key once for the cells that share it, and keeps every allowed path relative", () => {
    expect([...new Set(CELLS.map((cell) => cell.repo))].sort()).toEqual([
      "ci-gated", "db-app", "go-small", "java-small", "known-failing", "monorepo", "needs-secret", "node-small", "orders-ui", "orders-web", "org-install", "py-small",
      "rp-cachetools-rr", "rp-cachetools-ttl", "rp-humanize-si", "rp-slugify-charmap", "rp-strcase-camel",
    ]);
    for (const cell of CELLS) for (const path of cell.allowedPaths) expect(path.startsWith("/") || path.includes("..")).toBe(false);
  });
});
