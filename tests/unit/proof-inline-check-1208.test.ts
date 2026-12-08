// Beta 2026-12-08 (Full task, README gets one line): the task page said "0 of 1 requirements proven" for a correct change, because its check was an inline `python3 -c` that compares README.md with the base
// version (`git show $ROVARA_BASE_SHA:README.md`). Only `grep`-like readers were taken for "a check that reads the changed text" (FABLE-FIX-DESIGN-1207 2.8), so a one-line script that reads the file and
// exits non-zero on a difference counted as "this kind of check can't prove it". The rule now: an inline script (python -c, node -e) that only reads files (plus read-only git), compares what it read, can
// exit non-zero and names the changed document proves text in a change with no runtime behaviour, exactly like grep does. A script that always exits 0, writes, runs code or names another file still does not.
import { describe, expect, it } from "vitest";
import { inlineScriptIsReadOnlyCheck, inlineScriptNamedWords } from "../../packages/contracts/src/index.js";
import type { PlanDocument } from "../../packages/contracts/src/index.js";
import { commandNamesDocument } from "../../packages/broker/src/core/proof/content-only.js";
import { buildProofTable } from "../../packages/broker/src/core/proof/proof-table.js";

const py = (script: string) => ({ executable: "python3", args: ["-c", script] });
/** The check the beta task ran: the file equals the base file plus the one line. */
const EXACT = "import os,subprocess,sys; b=subprocess.check_output(['git','show',os.environ['ROVARA_BASE_SHA']+':README.md']).decode(); n=open('README.md').read(); sys.exit(0 if n==b.rstrip('\\n')+'\\nSlack full retest 1208b\\n' else 1)";

describe("an inline script that only reads files (proof of 1208)", () => {
  it("accepts the beta check and a plain read-and-compare in python and node", () => {
    expect(inlineScriptIsReadOnlyCheck(py(EXACT))).toBe(true);
    expect(inlineScriptIsReadOnlyCheck(py("import sys; sys.exit(0 if open('README.md').read().endswith('x\\n') else 1)"))).toBe(true);
    expect(inlineScriptIsReadOnlyCheck(py("assert open('README.md').read().endswith('x\\n')"))).toBe(true);
    expect(inlineScriptIsReadOnlyCheck({ executable: "node", args: ["-e", "process.exit(require('fs').readFileSync('README.md','utf8').endsWith('x\\n') ? 0 : 1)"] })).toBe(true);
  });

  it("refuses a script that cannot fail, writes, runs code, runs a shell or compares nothing", () => {
    expect(inlineScriptIsReadOnlyCheck(py("import sys; open('README.md').read(); sys.exit(0)"))).toBe(false);
    expect(inlineScriptIsReadOnlyCheck(py("import sys; t=open('README.md').read(); sys.exit(0 if t=='x' else 0)"))).toBe(false);
    expect(inlineScriptIsReadOnlyCheck(py("import sys; t=open('README.md').read(); open('README.md','w').write(t+'x'); sys.exit(0 if t!='y' else 1)"))).toBe(false);
    expect(inlineScriptIsReadOnlyCheck(py("import sys,subprocess; t=open('README.md').read(); subprocess.run(['pytest']); sys.exit(0 if t!='y' else 1)"))).toBe(false);
    expect(inlineScriptIsReadOnlyCheck(py("import sys,subprocess; t=open('README.md').read(); subprocess.check_output('git show HEAD:README.md; rm -rf x', shell=True); sys.exit(0 if t!='y' else 1)"))).toBe(false);
    expect(inlineScriptIsReadOnlyCheck(py("import sys,subprocess; t=open('README.md').read(); subprocess.check_output(['git','checkout','x']); sys.exit(0 if t!='y' else 1)"))).toBe(false);
    expect(inlineScriptIsReadOnlyCheck(py("import sys; t=open('README.md').read(); sys.exit(t!='x')"))).toBe(true);
    expect(inlineScriptIsReadOnlyCheck(py("import sys; sys.exit(1)"))).toBe(false);
    expect(inlineScriptIsReadOnlyCheck({ executable: "node", args: ["--test", "test/a.test.mjs"] })).toBe(false);
    expect(inlineScriptIsReadOnlyCheck({ executable: "node", args: ["-e", "require('./server.js'); process.exit(require('fs').readFileSync('a','utf8') === 'x' ? 0 : 1)"] })).toBe(false);
  });

  it("names the files its text names, so the check can be tied to the changed document", () => {
    expect(inlineScriptNamedWords(py(EXACT))).toContain("README.md");
    expect(commandNamesDocument(py(EXACT), ["README.md"])).toBe(true);
    expect(commandNamesDocument(py(EXACT), ["docs/guide.md"])).toBe(false);
    expect(commandNamesDocument(py("import sys; sys.exit(0 if open('NOTES.txt').read()=='x' else 1)"), ["README.md"])).toBe(false);
  });
});

const plan = (check: { executable: string; args: string[] }): PlanDocument => ({
  schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "README.md ends with the line \"Slack full retest 1208b\"" }],
  checks: { proposed: [{ id: "c1", label: "README is the base plus the line", command: { cwd: ".", ...check, timeoutSeconds: 30 } }], proves: { c1: ["1"] } },
});
const tableOf = (command: { executable: string; args: string[] }, over: { docsOnly?: boolean; changedDocuments?: string[] } = {}) => buildProofTable({
  plan: plan(command), docsOnly: over.docsOnly ?? true, changedDocuments: over.changedDocuments ?? ["README.md"], checkResults: [{ checkId: "c1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: "a".repeat(64),
} as never);

describe("the proof table counts an inline read-and-compare script in a documents-only change", () => {
  it("proves the beta requirement by reading the file", () => {
    const row = tableOf(py(EXACT)).rows[0]!;
    expect(row).toMatchObject({ result: "proven", basis: "file_content", readOnly: true });
  });

  it("does not prove it when the script cannot fail, names another file, or the change touches code", () => {
    expect(tableOf(py("import sys; open('README.md').read(); sys.exit(0)")).rows[0]!.result).toBe("passed");
    expect(tableOf(py("import sys; sys.exit(0 if open('NOTES.txt').read()=='x' else 1)")).rows[0]!.result).toBe("passed");
    expect(tableOf(py(EXACT), { docsOnly: false }).rows[0]!.result).toBe("passed");
    expect(tableOf(py(EXACT), { changedDocuments: ["docs/guide.md"] }).rows[0]!.result).toBe("passed");
  });
});
