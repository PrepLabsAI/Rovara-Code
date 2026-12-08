// Three holes in the "proven by reading the file" rule, found by the review of #1992 (each test below fails without its fix). A wrong "proven" is worse than an honest "not proven", so every fix only makes proof stricter.
//   (a) A model-written `sh -c <the built-in script> sh <text> <path>` was read as Rovara's own file check, without the built-in rules for the file and the text (an absolute path, `..`, a secret file, an empty text that makes
//       `file-contains` always pass). It is now a file check only if its file and text pass the SAME schema rules as the structured built-in check; otherwise it is a plain command and no reader.
//   (b) "Proven by reading the file" never looked at what the check did on the unchanged document: a reader planned with `expectOnBase: "pass"` (or none) that already passed there counted. Reading now proves only a check
//       expected to FAIL on the unchanged code that, when the plan's dry run tried it, did; and since 2026-12-08 only one whose recorded dry run on the unchanged code failed (a prediction with no recorded run proves nothing).
//   (c) The built-in script tested only the last part of the path for a symbolic link: a symlinked FOLDER above the file was followed. Run here in real shells (sh, dash, bash).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NOT_PROVEN_WHY_WORDS, WORKFLOW_BUILTIN_CHECK_KINDS, WorkflowBuiltinCheckInputSchema, builtinFileCheckCommand, builtinFileCheckOf, type PlanDocument, type WorkflowBuiltinCheckKind } from "../../packages/contracts/src/index.js";
import { isStaticReaderCommand } from "../../packages/broker/src/developer/plan-quality.js";
import { buildProofTable, type ProofTableInput } from "../../packages/broker/src/core/proof/proof-table.js";
import { proofContextWithBaseRuns } from "../../packages/broker/src/core/build-step/plan-input.js";

const CWD = "repo/sample";
const LINE = "Beta check Full 1208.";

const scriptOf = (kind: WorkflowBuiltinCheckKind, path = "README.md", text = "x"): string => builtinFileCheckCommand({ kind, cwd: CWD, path, text }).args[1]!;
/** The command a model could write by hand: the built-in script, with any text and file it likes. */
const shaped = (script: string, text: string, path: string) => ({ executable: "sh", args: ["-c", script, "sh", text, path] });

describe("(a) a model-written command with the built-in script is a file check only when its file and text follow the built-in rules", () => {
  // The same arguments, asked of the structured check's schema and of the command: they must agree on every one.
  const refused: Array<[string, string, string]> = [
    ["an empty text (`file-contains` would always pass)", "", "README.md"],
    ["an absolute path", "x", "/etc/hosts"],
    ["a path with `..`", "x", "../secret.md"],
    ["a `..` in the middle of a path", "x", "docs/../../secret.md"],
    ["a dotenv file", "x", ".env"],
    ["a dotenv file in a folder", "x", "config/.env.local"],
    ["a key file", "x", "keys/server.pem"],
    ["a file in the .git folder", "x", ".git/config"],
    ["a file in the .ssh folder", "x", ".ssh/known_hosts"],
    ["a text with a line break", "a\nb", "README.md"],
    ["a text with a control character", "a\u0001b", "README.md"],
    ["a text over 300 characters", "x".repeat(301), "README.md"],
    ["a path with a control character", "x", "a\tb.md"],
    ["a path with an empty part", "x", "docs//a.md"],
  ];
  const accepted: Array<[string, string]> = [["x", "README.md"], ["Beta check Full 1208.", "docs/guide.md"], ["x".repeat(300), "a/b/c/d.md"], ["-1", "notes.txt"]];

  for (const kind of WORKFLOW_BUILTIN_CHECK_KINDS) {
    it(`${kind}: refuses what the structured check refuses, and accepts what it accepts`, () => {
      for (const [why, text, path] of refused) {
        expect(WorkflowBuiltinCheckInputSchema.safeParse({ label: "l", kind, cwd: CWD, path, text }).success, `the structured check refuses ${why}`).toBe(false);
        const command = shaped(scriptOf(kind), text, path);
        expect(builtinFileCheckOf(command), `a hand-written script with ${why} is not a file check`).toBeUndefined();
        expect(isStaticReaderCommand(command), `a hand-written script with ${why} is not a reader`).toBe(false);
      }
      for (const [text, path] of accepted) {
        expect(WorkflowBuiltinCheckInputSchema.safeParse({ label: "l", kind, cwd: CWD, path, text }).success).toBe(true);
        const command = builtinFileCheckCommand({ kind, cwd: CWD, path, text });
        expect(builtinFileCheckOf(command)).toEqual({ kind, text, path });
        expect(isStaticReaderCommand(command)).toBe(true);
      }
    });
  }

  it("the quote-free script of a source file is held to the same rules", () => {
    const quoted = builtinFileCheckCommand({ kind: "file-contains", cwd: CWD, path: "a.ts", text: "'x'" });
    expect(quoted.args[1]).not.toBe(scriptOf("file-contains"));
    expect(builtinFileCheckOf(shaped(quoted.args[1]!, "'x'", "a.ts"))).toEqual({ kind: "file-contains", text: "'x'", path: "a.ts" });
    for (const [text, path] of [["", "a.ts"], ["'x'", "/etc/a.ts"], ["'x'", "../a.ts"], ["'x'", ".env"]] as const) {
      expect(builtinFileCheckOf(shaped(quoted.args[1]!, text, path)), `${text} ${path}`).toBeUndefined();
      expect(isStaticReaderCommand(shaped(quoted.args[1]!, text, path)), `${text} ${path}`).toBe(false);
    }
  });

  it("other shapes are never the built-in check: another shell, another script, an extra argument", () => {
    const good = builtinFileCheckCommand({ kind: "file-contains", cwd: CWD, path: "README.md", text: "x" });
    expect(builtinFileCheckOf({ executable: "bash", args: good.args })).toBeUndefined();
    expect(builtinFileCheckOf({ executable: "sh", args: [...good.args, "extra"] })).toBeUndefined();
    expect(builtinFileCheckOf({ executable: "sh", args: ["-c", 'grep -qF -e "$1" -- "$2"', "sh", "x", "README.md"] })).toBeUndefined();
  });

  describe("in the proof table of a documents-only change", () => {
    const table = (command: { executable: string; args: string[] }) => {
      const plan: PlanDocument = {
        schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
        claims: [{ id: "1", text: "README.md contains the new line" }],
        checks: { proposed: [{ id: "c1", label: "README contains the new line", command: { cwd: CWD, ...command, timeoutSeconds: 30 } }], proves: { c1: ["1"] }, expectOnBase: { c1: "fail" } },
      };
      // The dry run on the unchanged code is recorded as failed, so what these cases test is the command itself: only Rovara's own check, or a plain reader that names its file and text, proves.
      return buildProofTable({ plan, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: { c1: "failed" }, checkResults: [{ checkId: "c1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    };

    it("Rovara's own file check proves by reading; the same script with an empty text, an absolute path or a secret file does not", () => {
      expect(table(builtinFileCheckCommand({ kind: "file-contains", cwd: CWD, path: "README.md", text: LINE })).rows[0]).toMatchObject({ result: "proven", basis: "file_content" });
      for (const [text, path] of [["", "README.md"], [LINE, "/etc/hosts"], [LINE, "../README.md"], [LINE, ".env"]] as const) {
        const row = table(shaped(scriptOf("file-contains"), text, path)).rows[0]!;
        expect(row.result, `${text} ${path}`).toBe("passed");
        expect(row.basis).toBeUndefined();
      }
    });

    // Review of #1993: the scripts before the folder-link test (what in-flight plans hold, and what a model can copy by hand) still read as `test` and `grep`, so they are readers; with an empty text they always pass.
    // A shell script given its file and text as its own arguments, or a command with an empty argument, is never proof by reading: only Rovara's own check, held to its rules, is.
    const EARLIER = {
      contains: 'test ! -L "$2" && grep -qF -e "$1" -- "$2"',
      notContains: 'test ! -L "$2" && { grep -qF -e "$1" -- "$2"; test "$?" -eq 1; }',
      quoteFree: 'test -f "$2" && test -r "$2" && test ! -L "$2" && tr \'"\' "\'" < "$2" | grep -qF -e "$(printf %s "$1" | tr \'"\' "\'")"',
    };
    it("an earlier built-in script, or any shell script that reads its own arguments, proves nothing by reading, with any text", () => {
      for (const [name, script] of Object.entries(EARLIER)) {
        for (const text of [LINE, ""]) {
          const command = { executable: "sh", args: ["-c", script, "sh", text, "README.md"] };
          expect(isStaticReaderCommand(command), `${name} is still a reader`).toBe(true);
          const row = table(command).rows[0]!;
          expect(row.result, `${name} ${JSON.stringify(text)}`).toBe("passed");
          expect(row.basis).toBeUndefined();
        }
      }
      for (const command of [
        { executable: "bash", args: ["-c", 'grep -qF -e "$1" -- "$2"', "bash", LINE, "README.md"] },
        { executable: "sh", args: ["-c", 'grep -q "${1}" README.md'] },
        { executable: "sh", args: ["-c", 'for f in "$@"; do grep -q x "$f"; done', "sh", "README.md"] },
        { executable: "sh", args: ["-c", `sh -c 'grep -qF -e "$1" -- "$2"' sh '' README.md`] },
        { executable: "grep", args: ["-qF", "-e", "", "README.md"] },
      ]) expect(table(command).rows[0]!.result, command.args.join(" ")).toBe("passed");
      // A plain reader that names its file and text in full still proves.
      expect(table({ executable: "grep", args: ["-qF", "-e", LINE, "README.md"] }).rows[0]).toMatchObject({ result: "proven", basis: "file_content" });
    });
  });
});

describe("(b) reading proves only a check that fails without the change", () => {
  const plan = (kind: WorkflowBuiltinCheckKind, expectOnBase: Record<string, "pass" | "fail"> | undefined, claim = `README.md contains the line '${LINE}'`): PlanDocument => ({
    schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims: [{ id: "1", text: claim }],
    checks: { proposed: [{ id: "c1", label: "README check", command: { ...builtinFileCheckCommand({ kind, cwd: CWD, path: "README.md", text: LINE }), timeoutSeconds: 30 } }], proves: { c1: ["1"] }, ...(expectOnBase === undefined ? {} : { expectOnBase }) },
  });
  const RECORDED_FAILED = { checkBaseRuns: { c1: "failed" } } as const;
  const rowOf = (document: PlanDocument, extra: Partial<ProofTableInput> = {}) => buildProofTable({ plan: document, docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "c1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...extra }).rows[0]!;

  it("a check planned to fail on the unchanged code proves (the beta case: a README line appended, `file-ends-with`, expected to fail)", () => {
    expect(rowOf(plan("file-ends-with", { c1: "fail" }), RECORDED_FAILED)).toMatchObject({ result: "proven", basis: "file_content" });
    expect(rowOf(plan("file-contains", { c1: "fail" }), RECORDED_FAILED)).toMatchObject({ result: "proven", basis: "file_content" });
  });

  it("a check planned to PASS on the unchanged code (the text was already there) is checked, not proven, and the row says why", () => {
    const row = rowOf(plan("file-contains", { c1: "pass" }));
    expect(row).toMatchObject({ result: "passed", notProvenWhy: "passes_without_change" });
    expect(row.basis).toBeUndefined();
    expect(NOT_PROVEN_WHY_WORDS.passes_without_change).toBe("this check also passes without the change");
  });

  it("a check with no prediction proves nothing by reading either, and says only that nothing shows it fails without the change", () => {
    for (const expectOnBase of [undefined, {}]) {
      const row = rowOf(plan("file-contains", expectOnBase));
      expect(row.result).toBe("passed");
      expect(row.basis).toBeUndefined();
      expect(row.notProvenWhy).toBeUndefined();
    }
  });

  it("when the plan's dry run tried the check on the unchanged code, it must have failed there: a check that passed or could not run there does not prove", () => {
    expect(rowOf(plan("file-contains", { c1: "fail" }), { checkBaseRuns: { c1: "failed" } })).toMatchObject({ result: "proven", basis: "file_content" });
    const passed = rowOf(plan("file-contains", { c1: "fail" }), { checkBaseRuns: { c1: "passed" } });
    expect(passed).toMatchObject({ result: "passed", notProvenWhy: "passes_without_change" });
    expect(passed.basis).toBeUndefined();
    const broken = rowOf(plan("file-contains", { c1: "fail" }), { checkBaseRuns: { c1: "broken" } });
    expect(broken.result).toBe("passed");
    expect(broken.basis).toBeUndefined();
  });

  // Owner decision 2026-12-08: the plan's prediction alone no longer proves. Reading proves only when a recorded run of the check on the unchanged code failed.
  const NO_RECORD_WORDS = "it passed, but nothing shows it would fail without the change";
  it("a check predicted to fail, with NO recorded run on the unchanged code, is not proven, and the row says nothing shows it fails without the change", () => {
    for (const checkBaseRuns of [undefined, {}, { other: "failed" as const }]) {
      const row = rowOf(plan("file-contains", { c1: "fail" }), checkBaseRuns === undefined ? {} : { checkBaseRuns });
      expect(row.result).toBe("passed");
      expect(row.basis).toBeUndefined();
      expect(row.notProvenWhy).toBeUndefined();
      expect(NOT_PROVEN_WHY_WORDS.no_failing_run).toBe(NO_RECORD_WORDS);
    }
    const asked = buildProofTable({ plan: plan("file-contains", { c1: "fail" }), docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "c1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    expect(asked.rows[0]).toMatchObject({ result: "passed" });
  });

  it("a recorded failed run proves; a recorded passed run does not, and says it also passes without the change", () => {
    expect(rowOf(plan("file-contains", { c1: "fail" }), RECORDED_FAILED)).toMatchObject({ result: "proven", basis: "file_content" });
    const passed = rowOf(plan("file-contains", { c1: "fail" }), { checkBaseRuns: { c1: "passed" } });
    expect(passed).toMatchObject({ result: "passed", notProvenWhy: "passes_without_change" });
    expect(passed.basis).toBeUndefined();
  });

  it("a text requirement about a comment in a code change is held to the same rule", () => {
    const claim = "A comment 'Beta check Full 1208.' is at the top of README.md";
    const code = (expectOnBase: Record<string, "pass" | "fail">) => ({ ...plan("file-contains", expectOnBase, claim) });
    expect(rowOf(code({ c1: "fail" }), { docsOnly: false, ...RECORDED_FAILED })).toMatchObject({ result: "proven", basis: "file_content" });
    expect(rowOf(code({ c1: "fail" }), { docsOnly: false }).result).toBe("passed");
    expect(rowOf(code({ c1: "pass" }), { docsOnly: false })).toMatchObject({ result: "passed", notProvenWhy: "passes_without_change" });
    expect(rowOf(code({ c1: "fail" }), { docsOnly: false, checkBaseRuns: { c1: "passed" } }).result).toBe("passed");
  });

  it("a parent is proven by its children's reading only when every child's check fails without the change", () => {
    const children = (second: "pass" | "fail"): PlanDocument => ({
      schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
      claims: [{ id: "1", text: "README documents the change", children: [{ id: "1.1", text: "README.md has the line one" }, { id: "1.2", text: "README.md has the line two" }] }],
      checks: {
        proposed: ["c1", "c2"].map((id) => ({ id, label: id, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: CWD, path: "README.md", text: `line ${id}` }), timeoutSeconds: 30 } })),
        proves: { c1: ["1.1"], c2: ["1.2"] }, expectOnBase: { c1: "fail", c2: second },
      },
    });
    const table = (document: PlanDocument) => buildProofTable({ plan: document, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: { c1: "failed", c2: document.checks?.expectOnBase?.c2 === "fail" ? "failed" : "passed" }, checkResults: [{ checkId: "c1", status: "PASS" }, { checkId: "c2", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    expect(table(children("fail")).rows.map((row) => [row.claimId, row.result])).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "proven"]]);
    expect(table(children("pass")).rows.map((row) => [row.claimId, row.result])).toEqual([["1", "passed"], ["1.1", "proven"], ["1.2", "passed"]]);
  });
});

describe("(d) the recorded run on the unchanged code is the plan artifact's own (owner decision 2026-12-08)", () => {
  const KEY = "private/o/w/plan-documents/a1.json";
  const SHA = "a".repeat(64);
  const document = (): PlanDocument => ({
    schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
    claims: [{ id: "1", text: `README.md contains the line '${LINE}'` }],
    checks: { proposed: [{ id: "c1", label: "README check", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: CWD, path: "README.md", text: LINE }), timeoutSeconds: 30 } }], proves: { c1: ["1"] }, expectOnBase: { c1: "fail" } },
  });
  const record = (artifactSha256: string, cls: "passed" | "failed" | "broken" = "failed") => JSON.stringify({ schemaVersion: 1, status: "checked", artifactId: "plan-v1", artifactSha256, checkedAt: "2026-12-08T12:00:00.000Z", findings: [], notes: [], autoRevisions: 0, tried: [{ checkId: "c1", class: cls }] });
  const storeOf = (files: Record<string, string>) => ({ get: async (key: string) => (files[key] === undefined ? undefined : new TextEncoder().encode(files[key])) });
  const workflowOf = (sha256: string) => ({ artifacts: [{ artifactId: "plan-v1", type: "plan", version: 1, objectKey: KEY, sha256, createdAt: "2026-12-08T12:00:00.000Z" }] }) as never;
  const rowThrough = async (files: Record<string, string>, sha256 = SHA) => {
    const context = await proofContextWithBaseRuns(storeOf(files), workflowOf(sha256), undefined, { structured: document() });
    return { context, row: buildProofTable({ plan: document(), docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "c1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: undefined, checkBaseRuns: context?.checkBaseRuns }).rows[0]! };
  };

  it("the beta README case: the plan's dry run recorded it failed on the unchanged code, so it is proven 1 of 1", async () => {
    const { context, row } = await rowThrough({ "private/o/w/plan-documents/a1.quality.json": record(SHA, "failed") });
    expect(context?.checkBaseRuns).toEqual({ c1: "failed" });
    expect(row).toMatchObject({ result: "proven", basis: "file_content" });
  });

  it("no record at all (the plan check was off, the dry run never ran or timed out, the record could not be written): not proven", async () => {
    const { context, row } = await rowThrough({});
    expect(context?.checkBaseRuns).toBeUndefined();
    expect(row.result).toBe("passed");
    expect(row.basis).toBeUndefined();
  });

  it("a check the record says passed on the unchanged code is not proven", async () => {
    const { row } = await rowThrough({ "private/o/w/plan-documents/a1.quality.json": record(SHA, "passed") });
    expect(row).toMatchObject({ result: "passed", notProvenWhy: "passes_without_change" });
  });

  it("a record for another plan revision (another digest) is ignored: the approved plan has none, so it is not proven", async () => {
    const { context, row } = await rowThrough({ "private/o/w/plan-documents/a1.quality.json": record("b".repeat(64), "failed") });
    expect(context?.checkBaseRuns).toBeUndefined();
    expect(row.result).toBe("passed");
    expect(row.basis).toBeUndefined();
  });

  it("a record that says the plan was not checked (checks carried into a revision, the plan check off) records no run", async () => {
    const notChecked = JSON.stringify({ schemaVersion: 1, status: "not-checked", reason: "disabled", artifactId: "plan-v1", artifactSha256: SHA, checkedAt: "2026-12-08T12:00:00.000Z", findings: [], notes: [], autoRevisions: 0 });
    const { row } = await rowThrough({ "private/o/w/plan-documents/a1.quality.json": notChecked });
    expect(row.result).toBe("passed");
  });
});

describe("(c) the built-in file check refuses a path with a symbolic link anywhere above the file, in real shells", () => {
  const folder = mkdtempSync(join(tmpdir(), "proof-holes-1208-"));
  const put = (name: string, content: string) => { mkdirSync(join(folder, name, ".."), { recursive: true }); writeFileSync(join(folder, name), content); };
  put("top.md", `# Top\n${LINE}\n`);
  put("real/doc.md", `# Doc\n${LINE}\n`);
  put("real/deep/er/doc.md", `# Deep\n${LINE}\n`);
  put("real/sub.ts", `import { a } from "../src";\n// ${LINE}\n`);
  put("outside/secret.md", `# Secret\n${LINE}\n`);
  mkdirSync(join(folder, "work"));
  put("work/inner/doc.md", `# Inner\n${LINE}\n`);
  symlinkSync(join(folder, "real"), join(folder, "link"));
  symlinkSync(join(folder, "outside"), join(folder, "work", "escape"));
  symlinkSync(join(folder, "real", "deep"), join(folder, "real", "deeplink"));
  symlinkSync(join(folder, "real", "doc.md"), join(folder, "real", "docfile.md"));
  const SHELLS = ["/bin/sh", "/bin/dash", "/bin/bash"].filter((shell) => existsSync(shell));

  const run = (shell: string, kind: WorkflowBuiltinCheckKind, path: string, text: string): number => {
    const { args } = builtinFileCheckCommand({ kind, cwd: ".", path, text });
    try {
      execFileSync(shell, args, { cwd: folder, stdio: "pipe" });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };

  it("has the shells it is meant to run in", () => {
    expect(SHELLS).toEqual(expect.arrayContaining(["/bin/sh", "/bin/bash"]));
    expect(SHELLS.length).toBeGreaterThanOrEqual(2);
  });

  for (const shell of ["/bin/sh", "/bin/dash", "/bin/bash"]) {
    it(`${shell}: a file in a real folder is read; a file below a linked folder, at any depth, is not (file-contains, file-ends-with)`, () => {
      if (!existsSync(shell)) return;
      for (const kind of ["file-contains", "file-ends-with"] as const) {
        const text = kind === "file-ends-with" ? LINE : "Beta check";
        expect(run(shell, kind, "top.md", text), `${kind} top.md`).toBe(0);
        expect(run(shell, kind, "real/doc.md", text), `${kind} real/doc.md`).toBe(0);
        expect(run(shell, kind, "real/deep/er/doc.md", text), `${kind} deep`).toBe(0);
        expect(run(shell, kind, "work/inner/doc.md", text), `${kind} work/inner/doc.md`).toBe(0);
        // The folder above is a symbolic link.
        expect(run(shell, kind, "link/doc.md", text), `${kind} link/doc.md`).not.toBe(0);
        expect(run(shell, kind, "work/escape/secret.md", text), `${kind} work/escape/secret.md`).not.toBe(0);
        expect(run(shell, kind, "real/deeplink/er/doc.md", text), `${kind} a link two folders up`).not.toBe(0);
        expect(run(shell, kind, "link/deep/er/doc.md", text), `${kind} a link at the top`).not.toBe(0);
        // The file itself is a link (this was already refused).
        expect(run(shell, kind, "real/docfile.md", text), `${kind} a linked file`).not.toBe(0);
      }
    });

    it(`${shell}: file-not-contains fails (never passes) for a file below a linked folder, though the text is not in it`, () => {
      if (!existsSync(shell)) return;
      expect(run(shell, "file-not-contains", "real/doc.md", "absent text"), "real folder").toBe(0);
      expect(run(shell, "file-not-contains", "real/doc.md", LINE), "text present").not.toBe(0);
      expect(run(shell, "file-not-contains", "link/doc.md", "absent text"), "linked folder").not.toBe(0);
      expect(run(shell, "file-not-contains", "work/escape/secret.md", "absent text"), "linked folder in a folder").not.toBe(0);
      expect(run(shell, "file-not-contains", "real/deeplink/er/doc.md", "absent text"), "deep linked folder").not.toBe(0);
    });

    it(`${shell}: the script for a source file's quote style (JavaScript, TypeScript, Python) refuses a linked folder too`, () => {
      if (!existsSync(shell)) return;
      expect(builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "real/sub.ts", text: `from '../src'` }).args[1]).not.toBe(scriptOf("file-contains"));
      expect(run(shell, "file-contains", "real/sub.ts", `from '../src'`)).toBe(0);
      expect(run(shell, "file-contains", "link/sub.ts", `from '../src'`)).not.toBe(0);
    });

    it(`${shell}: a text or a file that looks like a shell option or a test word is still read as plain text`, () => {
      if (!existsSync(shell)) return;
      put("real/-dash.md", "-n\n!\n");
      expect(run(shell, "file-contains", "real/-dash.md", "-n")).toBe(0);
      expect(run(shell, "file-ends-with", "real/-dash.md", "!")).toBe(0);
      put("-first/doc.md", "x\n");
      expect(run(shell, "file-contains", "-first/doc.md", "x")).toBe(0);
    });
  }
});
