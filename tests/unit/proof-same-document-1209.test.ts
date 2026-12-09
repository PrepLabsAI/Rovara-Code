// Review of #2009 (older than it): a reading proof was carried by ANY failing check that read ANY changed document. A failing CHANGELOG.md check proved "README.md ends with X". Now the carrying check must read a
// changed document the requirement itself names (a case-insensitive path or file-name match against the requirement's words, or those of the requirement above it); a requirement that names none is never proven by reading.
import { describe, expect, it } from "vitest";
import type { PlanDocument } from "../../packages/contracts/src/index.js";
import { buildProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { builtinFileCheckCommand } from "../../packages/contracts/src/index.js";
import { commandReadsDocument, documentsNamedBy } from "../../packages/broker/src/core/proof/content-only.js";

const cwd = "repo/app";
const LINE = "Release notes retest 1209";
const reader = (id: string, file: string) => ({ id, label: `${file} holds the line`, command: { executable: "grep", args: ["-qF", LINE, file], cwd, timeoutSeconds: 600 } });
const planOf = (claims: PlanDocument["claims"], checks: Array<{ id: string; file: string; proves: string[] }>): PlanDocument => ({
  schemaVersion: 1, title: "Docs", why: [{ author: "Rovara member", text: "Docs." }], claims, notChanging: ["None"], risks: ["None"], decisions: [], filesChanged: ["repo/app/README.md", "repo/app/CHANGELOG.md"],
  checks: {
    expectOnBase: Object.fromEntries(checks.map((check) => [check.id, "fail"])),
    proposed: checks.map((check) => reader(check.id, check.file)),
    proves: Object.fromEntries(checks.map((check) => [check.id, check.proves])),
  },
});
const rowOf = (plan: PlanDocument, claimId = "1") => {
  const ids = plan.checks!.proposed.map((check) => check.id);
  return buildProofTable({
    plan, docsOnly: true, changedDocuments: ["README.md", "CHANGELOG.md"], checkBaseRuns: Object.fromEntries(ids.map((id) => [id, "failed" as const])),
    checkResults: ids.map((checkId) => ({ checkId, status: "PASS" as const })), scenarioRows: [], testProof: undefined, candidateDigest: undefined,
  }).rows.find((row) => row.claimId === claimId)!;
};
const claim = (text: string): PlanDocument["claims"] => [{ id: "1", text, evidence: [{ kind: "code", path: "repo/app/README.md", startLine: 1, endLine: 2, note: "The file." }] }];

describe("a reading proof reads a document the requirement names", () => {
  it("a failing CHANGELOG check cannot prove a README requirement", () => {
    const row = rowOf(planOf(claim(`README.md ends with the line "${LINE}".`), [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }]));
    expect(row.result).toBe("passed");
    expect(row.notProvenWhy).toBe("other_file");
  });

  it("a failing README check proves the README requirement", () => {
    const row = rowOf(planOf(claim(`README.md ends with the line "${LINE}".`), [{ id: "proposed-1", file: "README.md", proves: ["1"] }]));
    expect(row).toMatchObject({ result: "proven", basis: "file_content" });
  });

  it("a README check beside the CHANGELOG check carries the proof, the CHANGELOG check neither adds nor takes", () => {
    const row = rowOf(planOf(claim(`README.md ends with the line "${LINE}".`), [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }, { id: "proposed-2", file: "README.md", proves: ["1"] }]));
    expect(row.result).toBe("proven");
  });

  it("a requirement that names no file is not proven by reading", () => {
    for (const file of ["README.md", "CHANGELOG.md"]) {
      const row = rowOf(planOf(claim("The last line of the guide is the retest line."), [{ id: "proposed-1", file, proves: ["1"] }]));
      expect(row.result).toBe("passed");
    }
  });

  it("a requirement naming two documents is proven by a check reading either one, and by none that reads a third", () => {
    const text = `README.md and CHANGELOG.md both end with the line "${LINE}".`;
    expect(rowOf(planOf(claim(text), [{ id: "proposed-1", file: "README.md", proves: ["1"] }])).result).toBe("proven");
    expect(rowOf(planOf(claim(text), [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }])).result).toBe("proven");
    const third = (plan: PlanDocument) => buildProofTable({
      plan, docsOnly: true, changedDocuments: ["README.md", "CHANGELOG.md", "docs/guide.md"], checkBaseRuns: { "proposed-1": "failed" },
      checkResults: [{ checkId: "proposed-1", status: "PASS" as const }], scenarioRows: [], testProof: undefined, candidateDigest: undefined,
    }).rows[0]!;
    expect(third(planOf(claim(text), [{ id: "proposed-1", file: "docs/guide.md", proves: ["1"] }])).result).toBe("passed");
  });

  it("a part of a requirement is about the document its parent names", () => {
    const parts: PlanDocument["claims"] = [{ id: "1", text: "README.md is updated.", evidence: [], children: [{ id: "1.1", text: `The last line is "${LINE}".`, evidence: [] }] }];
    expect(rowOf(planOf(parts, [{ id: "proposed-1", file: "README.md", proves: ["1.1"] }]), "1.1").result).toBe("proven");
    expect(rowOf(planOf(parts, [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1.1"] }]), "1.1").result).toBe("passed");
  });

  it("a check planned for the parent does not prove a child about another document", () => {
    const parts: PlanDocument["claims"] = [{ id: "1", text: "The docs are updated.", evidence: [], children: [{ id: "1.1", text: `README.md ends with "${LINE}".`, evidence: [] }, { id: "1.2", text: `CHANGELOG.md ends with "${LINE}".`, evidence: [] }] }];
    const plan = planOf(parts, [{ id: "proposed-1", file: "README.md", proves: ["1"] }]);
    expect(rowOf(plan, "1.1").result).toBe("proven");
    expect(rowOf(plan, "1.2").result).toBe("passed");
  });
});

describe("review of #2011: quotes, bare names, a part's own document", () => {
  it("a document named only inside quoted text is not what the requirement is about", () => {
    for (const quoted of [`"see CHANGELOG.md"`, "\u201csee CHANGELOG.md\u201d", "`see CHANGELOG.md`", "'see CHANGELOG.md'", "\u2018see CHANGELOG.md\u2019"]) {
      const row = rowOf(planOf(claim(`README.md ends with ${quoted}.`), [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }]));
      expect(row.result, quoted).toBe("passed");
      expect(rowOf(planOf(claim(`README.md ends with ${quoted}.`), [{ id: "proposed-1", file: "README.md", proves: ["1"] }])).result, quoted).toBe("proven");
    }
  });

  it("a quote that is only the document's name still names it", () => {
    for (const subject of ["`README.md`", `"README.md"`, "`./readme.md`"]) {
      expect(rowOf(planOf(claim(`${subject} ends with "see CHANGELOG.md".`), [{ id: "proposed-1", file: "README.md", proves: ["1"] }])).result, subject).toBe("proven");
      expect(rowOf(planOf(claim(`${subject} ends with "see CHANGELOG.md".`), [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }])).result, subject).toBe("passed");
    }
  });

  it("a plan's \"The README gains a line\" names README.md by its bare name", () => {
    expect(rowOf(planOf(claim(`The README gains the line "${LINE}".`), [{ id: "proposed-1", file: "README.md", proves: ["1"] }])).result).toBe("proven");
    expect(rowOf(planOf(claim(`The README gains the line "${LINE}".`), [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }])).result).toBe("passed");
    expect(rowOf(planOf(claim("The changelog gains a release entry."), [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }])).result).toBe("proven");
  });

  it("a part that names its own document is about that document only, not its parent's too", () => {
    const parts: PlanDocument["claims"] = [{ id: "1", text: "README.md is updated.", evidence: [], children: [{ id: "1.1", text: `CHANGELOG.md ends with "${LINE}".`, evidence: [] }] }];
    expect(rowOf(planOf(parts, [{ id: "proposed-1", file: "README.md", proves: ["1"] }]), "1.1").result).toBe("passed");
    expect(rowOf(planOf(parts, [{ id: "proposed-1", file: "README.md", proves: ["1.1"] }]), "1.1").result).toBe("passed");
    expect(rowOf(planOf(parts, [{ id: "proposed-1", file: "CHANGELOG.md", proves: ["1"] }]), "1.1").result).toBe("proven");
  });
});

describe("review of #2011: a folder or recursive reader never carries the proof", () => {
  const named = `README.md ends with the line "${LINE}".`;
  const planWith = (commands: Array<{ executable: string; args: string[] }>): PlanDocument => ({
    ...planOf(claim(named), []),
    checks: {
      expectOnBase: Object.fromEntries(commands.map((_, index) => [`proposed-${String(index + 1)}`, "fail"])),
      proposed: commands.map((command, index) => ({ id: `proposed-${String(index + 1)}`, label: "reads", command: { ...command, cwd, timeoutSeconds: 600 } })),
      proves: Object.fromEntries(commands.map((_, index) => [`proposed-${String(index + 1)}`, ["1"]])),
    },
  });

  it("grep -r over '.' or a folder, or a glob matching two changed documents, passes but proves nothing", () => {
    for (const command of [
      { executable: "grep", args: ["-rqF", LINE, "."] }, { executable: "rg", args: ["-qF", LINE, "docs/"] }, { executable: "rg", args: ["-qF", LINE] },
      { executable: "git", args: ["grep", "-q", "-F", LINE, "HEAD", "--", "."] }, { executable: "git", args: ["grep", "-q", "-F", LINE, "HEAD", "--", "*.md"] },
    ]) expect(rowOf(planWith([command])).result, command.args.join(" ")).toBe("passed");
  });

  it("#2009's beta readers still prove it: the built-in end-of-file check, and git grep at HEAD on README.md", () => {
    const builtin = builtinFileCheckCommand({ kind: "file-ends-with", cwd, path: "README.md", text: LINE });
    expect(rowOf(planWith([{ executable: builtin.executable, args: [...builtin.args] }]))).toMatchObject({ result: "proven", basis: "file_content" });
    expect(rowOf(planWith([{ executable: "git", args: ["grep", "-q", "-F", LINE, "HEAD", "--", "README.md"] }]))).toMatchObject({ result: "proven", basis: "file_content" });
    expect(rowOf(planWith([{ executable: "git", args: ["grep", "-q", "-F", LINE, "HEAD", "--", "README.*"] }])).result).toBe("proven");
  });

  it("a folder reader beside the README reader neither adds nor takes", () => {
    expect(rowOf(planWith([{ executable: "grep", args: ["-qF", LINE, "README.md"] }, { executable: "grep", args: ["-rqF", LINE, "."] }])).result).toBe("proven");
  });
});

describe("commandReadsDocument", () => {
  const changed = ["README.md", "CHANGELOG.md", "docs/guide.md"];
  const reads = (executable: string, args: string[], documents = ["README.md"]) => commandReadsDocument({ executable, args }, documents, changed);
  it("counts an explicit file path or a glob that matches that changed document only", () => {
    expect(reads("grep", ["-qF", "x", "README.md"])).toBe(true);
    expect(reads("grep", ["-qF", "x", "./README.md"])).toBe(true);
    expect(reads("grep", ["-q", "-e", "x", "--", "README.md"])).toBe(true);
    expect(reads("/usr/bin/grep", ["-qF", "x", "repo/app/README.md"])).toBe(true);
    expect(reads("git", ["grep", "-q", "-F", "x", "HEAD", "--", "README.md"])).toBe(true);
    expect(reads("git", ["grep", "-q", "-F", "x", "HEAD", "--", "READ*"])).toBe(true);
    expect(reads("sed", ["-n", "$p", "docs/guide.md"], ["docs/guide.md"])).toBe(true);
    expect(reads("test", ["-f", "README.md"])).toBe(true);
    expect(reads("tail", ["-n", "1", "README.md"])).toBe(true);
  });
  it("never counts a folder, '.', a glob over several changed documents, the searched-for text or a pathspec with magic", () => {
    expect(reads("grep", ["-rqF", "x", "."])).toBe(false);
    expect(reads("grep", ["-rqF", "x", "docs"], ["docs/guide.md"])).toBe(false);
    expect(reads("rg", ["-qF", "x", "docs/"], ["docs/guide.md"])).toBe(false);
    expect(reads("git", ["grep", "-q", "x", "HEAD", "--", "*.md"])).toBe(false);
    expect(reads("grep", ["-qF", "README.md", "CHANGELOG.md"])).toBe(false);
    expect(reads("git", ["grep", "-q", "README.md", "HEAD"])).toBe(false);
    expect(reads("grep", ["-qF", "--", "README.md", "CHANGELOG.md"])).toBe(false);
    expect(reads("git", ["diff", "--quiet", "BASE", "HEAD", "--", ".", ":(exclude)README.md"])).toBe(false);
  });
});

describe("documentsNamedBy", () => {
  it("leaves quoted text out, unless the quote is only a document's name", () => {
    const documents = ["README.md", "CHANGELOG.md"];
    expect(documentsNamedBy(['README.md ends with "see CHANGELOG.md"'], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(["README.md ends with \u201csee CHANGELOG.md\u201d"], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(["README.md ends with `see CHANGELOG.md`"], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(["README.md ends with 'see CHANGELOG.md'"], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(["README.md ends with \u2018see CHANGELOG.md\u2019"], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(['README.md ends with "see CHANGELOG.md'], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(["`CHANGELOG.md` gains a line"], documents)).toEqual(["CHANGELOG.md"]);
    expect(documentsNamedBy(["The README's last line"], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(['"see CHANGELOG.md"'], documents)).toEqual([]);
  });

  it("takes a bare name (the stem, as #2007 reads it) only when one changed document has it", () => {
    expect(documentsNamedBy(["The README gains a line"], ["README.md", "CHANGELOG.md"])).toEqual(["README.md"]);
    expect(documentsNamedBy(["The readme gains a line"], ["docs/Readme.rst"])).toEqual(["docs/Readme.rst"]);
    expect(documentsNamedBy(["The README gains a line"], ["README.md", "docs/README.md"])).toEqual([]);
    expect(documentsNamedBy(["The index gains a line"], ["docs/index.md"])).toEqual([]);
    expect(documentsNamedBy(["The FAQ gains a line"], ["FAQ.md"])).toEqual([]);
    expect(documentsNamedBy(["The readmes, my_readme, README.txt"], ["README.md"])).toEqual([]);
  });

  it("the nearest text that names a document decides", () => {
    const documents = ["README.md", "CHANGELOG.md"];
    expect(documentsNamedBy(["CHANGELOG.md ends with x", "README.md is updated"], documents)).toEqual(["CHANGELOG.md"]);
    expect(documentsNamedBy(["The last line is x", "README.md is updated", "CHANGELOG.md too"], documents)).toEqual(["README.md"]);
  });


  it("matches a path or a file name, any case, whole names only", () => {
    const documents = ["README.md", "docs/Guide.md", "CHANGELOG.md"];
    expect(documentsNamedBy(["readme.MD ends with x"], documents)).toEqual(["README.md"]);
    expect(documentsNamedBy(["docs/guide.md"], documents)).toEqual(["docs/Guide.md"]);
    expect(documentsNamedBy(["the file GUIDE.md ends with x"], documents)).toEqual(["docs/Guide.md"]);
    expect(documentsNamedBy(["The NOTREADME.md file, my-README.md, README.md.bak"], documents)).toEqual([]);
    expect(documentsNamedBy(["(README.md), then CHANGELOG.md."], documents)).toEqual(["README.md", "CHANGELOG.md"]);
    expect(documentsNamedBy(["Nothing named here"], documents)).toEqual([]);
  });
});
