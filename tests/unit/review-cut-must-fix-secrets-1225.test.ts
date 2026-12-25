// OP-MUSTFIX 1225 (review fixes 1 and 2): the words of a finding read from an answer that could not be read in full are shown only when the string is certain: it unescapes cleanly, it ends where a finding's string ends, and no secret
// is hidden in it by an escape. Otherwise the finding still COUNTS but has no words. And every `"findings": [` list is read wherever it stands outside a string, not only one that follows a bare `{`.
import { describe, expect, it } from "vitest";
import { redactText } from "@agentx/contracts";
import { runGrownReviews, type CheckingModel } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { visibleFindings } from "../../packages/broker/src/core/build-step/tier-review-visible.js";

const FULL: CheckingModel = { model: { provider: "stand-in", modelId: "scripted" }, sameModelAsChecked: false };
const CLEAN = JSON.stringify({ findings: [] });
async function round(answer: string) {
  return runGrownReviews({ call: async ({ purpose }) => (purpose === "code_review" ? answer : CLEAN), model: FULL, level: "standard", files: ["a.ts"], patchText: "diff" });
}
const shownOf = async (answer: string): Promise<string> => ((await round(answer)).items ?? []).map((item) => item.text).join("\n");
/** The longest piece of `secret` that `text` holds. */
function longestPiece(text: string, secret: string): number {
  let longest = 0;
  for (let from = 0; from < secret.length; from += 1) while (from + longest < secret.length && text.includes(secret.slice(from, from + longest + 1))) longest += 1;
  return longest;
}

/** Ten kinds of secret the redaction knows; `hide` is the part that must never show (for a URL or a header, the secret inside it). */
const SECRETS: Array<{ kind: string; whole: string; hide: string }> = [
  { kind: "github token", whole: ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_"), hide: "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" },
  { kind: "aws key", whole: "AKIA" + "IOSFODNN7EXAMPLE", hide: "AKIAIOSFODNN7EXAMPLE" },
  { kind: "api key", whole: ["sk", "ant", "api03", ["Zx9Yw8Vu7Ts6Rq5P", "o4Nm3Lk2Jh1Gf0Ed"].join("")].join("-"), hide: ["Zx9Yw8Vu7Ts6Rq5P", "o4Nm3Lk2Jh1Gf0Ed"].join("") },
  { kind: "database url", whole: "postgres://admin:Sup3rS3cretPw@db.example.com/app", hide: "Sup3rS3cretPw" },
  { kind: "jwt", whole: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"].join("."), hide: "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk" },
  { kind: "bearer header", whole: "Bearer abcDEF123456ghiJKL789012mnoPQR", hide: "abcDEF123456ghiJKL789012mnoPQR" },
  { kind: "slack token", whole: ["xoxb", "123456789012", "123456789012", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-"), hide: "AbCdEfGhIjKlMnOpQrStUvWx" },
  { kind: "private key", whole: "-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-----END PRIVATE KEY-----", hide: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC" },
  { kind: "password setting", whole: "password=Sup3rS3cretPw99", hide: "Sup3rS3cretPw99" },
  { kind: "npm token", whole: "npm_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789", hide: "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789" },
];
const open = "{\"findings\": [{\"mustFix\": true, \"text\": ";

describe("the words of a finding from a broken answer never show part of a secret", () => {
  it("the fuzz's own secrets are ones the redaction knows (so the fuzz tests the reader, not the list)", () => {
    for (const secret of SECRETS) expect(longestPiece(redactText(`x ${secret.whole} y`), secret.hide), secret.kind).toBeLessThan(6);
  });

  /** The ways a string can be damaged around the secret in it, each as the JSON string literal the answer holds. */
  const damaged = (secret: { whole: string; hide: string }): Array<[string, string]> => {
    const text = `the value ${secret.whole} is logged here`;
    const lit = JSON.stringify(text);
    const at = lit.indexOf(secret.hide) + Math.floor(secret.hide.length / 2);
    const inToken = (insert: string) => `${lit.slice(0, at)}${insert}${lit.slice(at)}`;
    return [
      ["a bad escape elsewhere", `"\\q ${lit.slice(1)}`],
      ["a bad escape and escaped slashes", `"\\q ${lit.slice(1).replace(/\//gu, "\\/")}`],
      ["a unicode escape in the token", inToken("\\u0041")],
      ["a clean newline escape in the token", inToken("\\n")],
      ["a clean zero-width escape in the token", inToken("\\u200b")],
      ["a raw quote in the token", inToken("\"")],
      ["a raw quote and a comma after it", inToken("\", ")],
      ["a raw newline in the token", inToken("\n")],
      ["a lone backslash at the end of the token", `${lit.slice(0, at)}\\\\${lit.slice(at)}`.replace(/\\\\(?=.)/u, "\\")],
    ];
  };

  it.each(SECRETS)("$kind: no part of 6 or more characters shows in any damaged string, and the finding still counts", async (secret) => {
    for (const [label, literal] of damaged(secret)) {
      const answer = `${open}${literal}}]}`;
      const result = await round(answer);
      expect(result.mustFix, `${label}: still counts`).toBeGreaterThanOrEqual(1);
      expect(longestPiece(await shownOf(answer), secret.hide), `${label}: shown ${JSON.stringify(await shownOf(answer))}`).toBeLessThan(6);
    }
  });

  it.each(SECRETS)("$kind: nor at any place the answer is cut, nor when a damaged string is cut", async (secret) => {
    for (const [label, literal] of damaged(secret)) {
      const answer = `${open}${literal}`;
      for (let end = open.length + 1; end <= answer.length; end += 1) {
        expect(longestPiece(await shownOf(answer.slice(0, end)), secret.hide), `${label}, cut at ${String(end)}`).toBeLessThan(6);
      }
    }
  });

  it("a string that is certain still shows its words, redacted (nothing useful is lost where nothing is in doubt)", async () => {
    const secret = SECRETS[0]!;
    const words = await shownOf(`${open}${JSON.stringify(`a token ${secret.whole} is committed`)}, "extra": 1}]}`);
    expect(words).toContain("is committed");
    expect(longestPiece(words, secret.hide)).toBeLessThan(6);
  });

  it("a string cut off, or ended where a finding's string does not end, gives no words at all", () => {
    expect(visibleFindings(`${open}"half a sentence that is cut`)).toEqual([{ mustFix: true, text: undefined }]);
    expect(visibleFindings(`${open}"ends"early and goes on"}]}`)).toEqual([{ mustFix: true, text: undefined }]);
    expect(visibleFindings(`${open}"bad \\q escape"}]}`)).toEqual([{ mustFix: true, text: undefined }]);
    expect(visibleFindings(`${open}"a clean one", "x": 1}]}`)).toEqual([{ mustFix: true, text: "a clean one" }]);
  });
});

describe("every findings list is read, wherever its key stands outside a string", () => {
  it("an extra key first, then the list cut off", () => {
    expect(visibleFindings('{"summary": "two things", "findings": [{"text": "a bug", "mustFix": true}, {"text": "an other')).toEqual([{ mustFix: true, text: "a bug" }, { mustFix: false, text: undefined }]);
    expect(visibleFindings('{"version": 1, "findings" : [ {"mustFix": true, "text": "x"')[0]?.mustFix).toBe(true);
  });
  it("every list is read, not only the first, and a key inside a string is a string", () => {
    expect(visibleFindings('{"findings": []} then {"findings": [{"text": "late", "mustFix": true}]}').map((finding) => finding.mustFix)).toEqual([true]);
    expect(visibleFindings('{"findings": [{"text": "a", "mustFix": false}], "other": {"findings": [{"text": "b", "mustFix": true}]}}').map((finding) => finding.mustFix)).toEqual([false, true]);
    expect(visibleFindings('{"note": "the \\"findings\\": [{\\"mustFix\\": true}] shape", "findings": []}')).toEqual([]);
    expect(visibleFindings('{"note": "a \\"findings\\": [ in a string", "findings": [{"text": "x", "mustFix": true}]')[0]?.mustFix).toBe(true);
  });
  it("no new spellings or words: must_fix, yes and prose say nothing", () => {
    expect(visibleFindings('{"findings": [{"text": "x", "must_fix": true}, {"text": "y", "mustFix": "yes"}, {"text": "z", "mustFix": 1}]}').map((finding) => finding.mustFix)).toEqual([false, false, false]);
    expect(visibleFindings("This must be fixed before it merges. findings: [one]")).toEqual([]);
  });
});
