// The security review is scaled by what the change touches (owner decision 2026-12-06): the tier decides the security reviewer's instructions and which finding kinds may block. A robustness or quality finding never blocks
// as "security"; it is a note. Nothing changes for a review that was sent no tier (an older broker): it reads as before.
import { describe, expect, it } from "vitest";
import {
  WorkflowReviewFindingSchema, WorkflowReviewReportSchema, findingBlocks, parseWorkflowReviewerResponse, reviewJsonShape, reviewerFocus, securityClassNamed, securityFindingUnderTier, securityKindBlocksAt, securityTierFocus, SECURITY_CLASS_PHRASES,
  type SecurityReviewLevel,
} from "@agentx/contracts";

const LEVELS: SecurityReviewLevel[] = ["light", "normal", "full"];
const finding = (kind: string | undefined, extra: Record<string, unknown> = {}) => ({ text: "A problem", origin: "INTRODUCED", severity: "MEDIUM", file: "src/a.ts", line: 3, blocking: true, ...(kind === undefined ? {} : { kind }), ...extra });
const answer = (...findings: unknown[]) => JSON.stringify({ findings });
const read = (level: SecurityReviewLevel | undefined, ...findings: unknown[]) => parseWorkflowReviewerResponse(answer(...findings), { role: "SECURITY", notes: true, ...(level === undefined ? {} : { securityLevel: level }) });

describe("which finding kinds may block", () => {
  it("a robustness or quality finding never blocks as security, whatever its severity or flag", () => {
    for (const kind of ["robustness", "quality", "outside_tier"]) {
      expect(findingBlocks({ origin: "INTRODUCED", severity: "HIGH", blocking: true, kind }, "SECURITY")).toBe(false);
      expect(findingBlocks({ origin: "INTRODUCED", severity: "LOW", kind }, "SECURITY")).toBe(false);
    }
  });

  it("a secret, a dangerous file and a security finding still block, and a finding with no kind blocks as it always did", () => {
    for (const kind of ["secret", "dangerous_file", "security", undefined]) expect(findingBlocks({ origin: "INTRODUCED", blocking: false, severity: "LOW", kind }, "SECURITY")).toBe(true);
  });

  it("the kind only changes the security reviewer: the code reviewer's rules are the ones they were", () => {
    expect(findingBlocks({ origin: "INTRODUCED", severity: "HIGH", kind: "robustness" }, "CRITIC")).toBe(true);
    expect(findingBlocks({ origin: "INTRODUCED", blocking: false, severity: "LOW", kind: "quality" }, "CRITIC")).toBe(false);
  });

  it("the light level blocks only on a secret or a dangerous file type; normal and full on any security kind", () => {
    expect(securityKindBlocksAt("light", "secret")).toBe(true);
    expect(securityKindBlocksAt("light", "dangerous_file")).toBe(true);
    expect(securityKindBlocksAt("light", "security")).toBe(false);
    expect(securityKindBlocksAt("light", undefined)).toBe(false);
    for (const level of ["normal", "full"] as const) {
      expect(securityKindBlocksAt(level, "security")).toBe(true);
      expect(securityKindBlocksAt(level, "robustness")).toBe(false);
      expect(securityKindBlocksAt(level, "quality")).toBe(false);
    }
  });

  it("securityFindingUnderTier turns what the level does not check into a note and never makes a note block", () => {
    expect(securityFindingUnderTier({ kind: "robustness" as const, blocking: true }, "full")).toMatchObject({ kind: "robustness", blocking: false });
    expect(securityFindingUnderTier({ kind: "security" as const, blocking: true }, "light")).toMatchObject({ kind: "outside_tier", blocking: false });
    expect(securityFindingUnderTier({ kind: "secret" as const, blocking: true }, "light")).toEqual({ kind: "secret", blocking: true });
    expect(securityFindingUnderTier({ blocking: true }, "light")).toEqual({ blocking: true });
  });
});

describe("a security review read under a tier", () => {
  it("light: the README task's input-validation finding is a note and the review passes", () => {
    const result = read("light", finding("robustness", { text: "No input validation on the title" }), finding("security", { text: "Unvalidated input could be abused" }));
    expect(result.status).toBe("PASS");
    expect(result.findings.map((entry) => [entry.kind, entry.blocking])).toEqual([["robustness", false], ["outside_tier", false]]);
    // The report schema agrees: a passing review with only notes is valid.
    expect(WorkflowReviewReportSchema.safeParse({ operationId: "00000000-0000-4000-8000-000000000001", candidateDigest: "a".repeat(64), role: "SECURITY", provider: "p", version: "v", status: result.status, findings: result.findings, readOnly: true, recordedAt: "2026-12-06T12:00:00.000Z" }).success).toBe(true);
  });

  it("light: a committed secret and a dangerous file type block", () => {
    expect(read("light", finding("secret", { severity: "HIGH" })).status).toBe("FINDINGS");
    expect(read("light", finding("dangerous_file")).status).toBe("FINDINGS");
  });

  it("normal and full: a security finding blocks and a robustness finding is a note", () => {
    for (const level of ["normal", "full"] as const) {
      expect(read(level, finding("security")).status).toBe("FINDINGS");
      const robust = read(level, finding("robustness", { severity: "HIGH" }), finding("quality"));
      expect(robust.status).toBe("PASS");
      expect(robust.findings.every((entry) => entry.blocking === false)).toBe(true);
    }
  });

  it("with no tier a review reads as before: a security finding blocks even when marked not blocking, and nothing is rewritten", () => {
    const result = read(undefined, finding(undefined, { blocking: false }));
    expect(result.status).toBe("FINDINGS");
    expect(result.findings[0]).not.toHaveProperty("kind");
  });

  it("a code reviewer's answer is never touched by a security level", () => {
    const result = parseWorkflowReviewerResponse(answer(finding("security")), { role: "CRITIC", notes: true, securityLevel: "light" });
    expect(result.findings[0]).toMatchObject({ kind: "security", blocking: true });
  });

  it("an older broker (notes false) gets no kind rules at all", () => {
    const result = parseWorkflowReviewerResponse(answer(finding("robustness")), { role: "SECURITY", notes: false, securityLevel: "light" });
    expect(result.status).toBe("FINDINGS");
    expect(result.findings[0]).not.toHaveProperty("kind");
  });

  it("the finding schema accepts only the known kinds", () => {
    expect(WorkflowReviewFindingSchema.safeParse(finding("quality")).success).toBe(true);
    expect(WorkflowReviewFindingSchema.safeParse(finding("nonsense")).success).toBe(false);
  });
});

describe("blocking does not rest on the reviewer's own label", () => {
  it("each security class is named by a small phrase list kept in data, matched on whole words", () => {
    expect(Object.keys(SECURITY_CLASS_PHRASES).sort()).toEqual(["auth_bypass", "deserialization", "injection", "path_traversal", "rce", "secret_exposure", "ssrf", "xss"]);
    const cases: Array<[string, string]> = [
      ["The query string reaches the SQL query unescaped: SQL injection", "injection"],
      ["A caller can bypass the authorization check by sending another user's id", "auth_bypass"],
      ["Privilege escalation through the role field", "auth_bypass"],
      ["The handler logs the token on every request", "secret_exposure"],
      ["The error response leaks credentials to the caller", "secret_exposure"],
      ["A caller-chosen URL is fetched server-side (SSRF)", "ssrf"],
      ["The file name allows path traversal out of the upload folder", "path_traversal"],
      ["User input reaches exec(): remote code execution", "rce"],
      ["Untrusted bytes are deserialized with pickle", "deserialization"],
      ["The title is rendered unescaped, a stored XSS", "xss"],
      ["Cross-site scripting through the name field", "xss"],
    ];
    for (const [text, securityClass] of cases) expect(securityClassNamed(text), text).toBe(securityClass);
    for (const text of ["Missing input validation on the title", "Error handling swallows the failure", "The README does not explain the new flag", "Consider a timeout on this call", "Rename the variable", "The tokenizer is slow", "Pickled cucumbers"]) {
      expect(securityClassNamed(text), text).toBeUndefined();
    }
  });

  it("an exploit mislabelled robustness or quality blocks at normal and full, even when the reviewer marked it not blocking", () => {
    for (const level of ["normal", "full"] as const) {
      for (const kind of ["robustness", "quality"]) {
        const result = read(level, finding(kind, { severity: "HIGH", blocking: false, text: "The id parameter is concatenated into the SQL query: SQL injection" }));
        expect(result.status, `${level} ${kind}`).toBe("FINDINGS");
        expect(result.findings[0]).toMatchObject({ kind: "security" });
        expect(result.findings[0]?.blocking).toBeUndefined();
      }
    }
  });

  it("the README task's robustness finding still never blocks: no security class named, and at the light level even a named one is outside the check", () => {
    const plainRobustness = finding("robustness", { severity: "HIGH", text: "The README does not describe input validation for the new option" });
    for (const level of LEVELS) expect(read(level, plainRobustness).status, level).toBe("PASS");
    const named = read("light", finding("robustness", { severity: "HIGH", text: "The example in the README could invite an XSS if copied" }));
    expect(named.status).toBe("PASS");
    expect(named.findings[0]).toMatchObject({ kind: "outside_tier", blocking: false });
  });

  it("findingBlocks reads the words too, so a stored or untiered robustness finding that names a class blocks, and one that does not stays a note", () => {
    expect(findingBlocks({ origin: "INTRODUCED", severity: "HIGH", blocking: false, kind: "robustness", text: "Path traversal through the archive entry names" }, "SECURITY")).toBe(true);
    expect(findingBlocks({ origin: "INTRODUCED", severity: "HIGH", blocking: false, kind: "robustness", text: "Missing input validation" }, "SECURITY")).toBe(false);
    expect(findingBlocks({ origin: "INTRODUCED", severity: "HIGH", kind: "outside_tier", text: "Path traversal through the archive entry names" }, "SECURITY")).toBe(false);
    expect(read(undefined, finding("robustness", { text: "Server-side request forgery via the webhook URL" })).status).toBe("FINDINGS");
  });
});

describe("the instructions follow the tier", () => {
  it("light asks for secrets and dangerous file types only, and says why", () => {
    const focus = reviewerFocus("SECURITY", { level: "light", reason: "docs-only change" });
    expect(focus).toContain("LIGHT security check: docs-only change");
    expect(focus).toMatch(/secret/u);
    expect(focus).toMatch(/dangerous file type/u);
    expect(focus).toMatch(/Do not review anything else: not logic, not input validation/u);
  });

  it("normal separates security from robustness, and full is a checklist that names what it touched", () => {
    expect(reviewerFocus("SECURITY", { level: "normal", reason: "an ordinary code change" })).toMatch(/robustness, not security/u);
    const full = reviewerFocus("SECURITY", { level: "full", reason: "a dependency manifest or lock file (package.json)" });
    expect(full).toContain("FULL security review: this change touches a dependency manifest or lock file (package.json)");
    for (const item of ["Authentication and authorization", "Secrets", "Money", "Infrastructure", "Dependency manifests", "Network and command execution", "User data"]) expect(full).toContain(item);
    expect(full).toMatch(/missing check anywhere else is robustness/u);
  });

  it("every level's focus differs, and with no tier the one focus it always was; the code reviewer's focus never changes", () => {
    expect(new Set(LEVELS.map((level) => securityTierFocus({ level, reason: "x" }))).size).toBe(3);
    expect(reviewerFocus("SECURITY")).toMatch(/Review security boundaries, authorization, input validation/u);
    expect(reviewerFocus("CRITIC", { level: "light", reason: "x" })).toBe(reviewerFocus("CRITIC"));
  });

  it("the answer shape asks for a kind only under a tier, only for the security reviewer, and never without the blocking flag", () => {
    expect(reviewJsonShape("SECURITY", { notes: true, securityTier: true })).toContain('"kind":"secret"|"dangerous_file"|"security"|"robustness"|"quality"');
    expect(reviewJsonShape("SECURITY", { notes: true, securityTier: true })).toMatch(/Only secret, dangerous_file and security findings can block/u);
    expect(reviewJsonShape("SECURITY", { notes: true })).not.toContain('"kind"');
    expect(reviewJsonShape("CRITIC", { notes: true, securityTier: true })).not.toContain('"kind"');
    expect(reviewJsonShape("SECURITY", { notes: false, securityTier: true })).not.toContain('"kind"');
  });
});
