// G1204-59: a check Rovara wrote itself is named in plain words (the Checks panel and the Proof table show this name), never as the `sh -c` script or the git command line.
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, plainCheckLabel } from "../../packages/contracts/src/index.js";

describe("plainCheckLabel", () => {
  it("names a file check by the file and the text it looks for", () => {
    expect(plainCheckLabel(builtinFileCheckCommand({ kind: "file-contains", cwd: "repo/x", path: "README.md", text: "Beta check Quick 1204b." }))).toBe('README.md contains "Beta check Quick 1204b."');
    expect(plainCheckLabel(builtinFileCheckCommand({ kind: "file-not-contains", cwd: "repo/x", path: "src/a.ts", text: "TODO" }))).toBe('src/a.ts does not contain "TODO"');
  });

  it("cuts long text, keeps one line and never lets a quote end the quoted text early", () => {
    const label = plainCheckLabel(builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "a.md", text: `say "hi"\n${"long ".repeat(40)}` }))!;
    expect(label).not.toContain("\n");
    expect(label.startsWith("a.md contains \"say 'hi' long long")).toBe(true);
    expect(label.endsWith('…"')).toBe(true);
    expect(Array.from(label).length).toBeLessThan(90);
  });

  it("names the base-commit git checks, with the variable or a typed commit id", () => {
    const sha = "b".repeat(40);
    expect(plainCheckLabel({ executable: "git", args: ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", ".", ":(exclude)README.md"] })).toBe("Only the planned files changed");
    expect(plainCheckLabel({ executable: "git", args: ["diff", "--quiet", sha, "HEAD", "--", ":(exclude)README.md", ":!docs/a.md"] })).toBe("Only the planned files changed");
    expect(plainCheckLabel({ executable: "git", args: ["diff", "--name-only", sha] })).toBe("The files changed since the task started");
  });

  it("never gives a broader or different git diff the name of a narrower check", () => {
    const base = "$ROVARA_BASE_SHA";
    const unnamed = (args: string[]) => expect(plainCheckLabel({ executable: "git", args }), args.join(" ")).toBeUndefined();
    unnamed(["diff", "--quiet", base, "HEAD"]); // no file may change at all: not "only the planned files"
    unnamed(["diff", "--quiet", base, "HEAD", "--", "."]);
    unnamed(["diff", "--quiet", base, "HEAD", "--", "src/"]); // narrowed to a folder
    unnamed(["diff", "--quiet", base, "HEAD", "--", ".", ":(exclude)README.md", "src/"]);
    unnamed(["diff", "--quiet", "--diff-filter=A", base, "HEAD", "--", ".", ":(exclude)README.md"]);
    unnamed(["diff", "--quiet", base, "HEAD~1", "--", ".", ":(exclude)README.md"]);
    unnamed(["diff", "--quiet", "HEAD", base, "--", ".", ":(exclude)README.md"]);
    unnamed(["diff", "--quiet", `${base}..HEAD`, "--", ".", ":(exclude)README.md"]);
    unnamed(["diff", "--name-only", base, "HEAD", "--", "src/"]);
    unnamed(["diff", "--name-only", "--diff-filter=D", base, "HEAD"]);
    unnamed(["diff", "--name-only", "--quiet", base, "HEAD", "--", ".", ":(exclude)README.md"]);
    expect(plainCheckLabel({ executable: "git", args: ["diff", "--name-only", base, "HEAD", "--", "."] })).toBe("The files changed since the task started");
  });

  it("cuts text on whole characters and drops invisible format characters", () => {
    const emoji = "\u{1F600}".repeat(70);
    const label = plainCheckLabel(builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "a.md", text: emoji }))!;
    expect(label).toBe(`a.md contains "${"\u{1F600}".repeat(59)}…"`);
    expect(plainCheckLabel(builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "a.md", text: "a\u202Eb\u200Dc" }))).toBe('a.md contains "abc"');
  });

  it("has no plain name for any other command, so it keeps its own line", () => {
    expect(plainCheckLabel({ executable: "npm", args: ["test"] })).toBeUndefined();
    expect(plainCheckLabel({ executable: "git", args: ["diff", "--quiet"] })).toBeUndefined();
    expect(plainCheckLabel({ executable: "git", args: ["log", "--name-only", "$ROVARA_BASE_SHA"] })).toBeUndefined();
    expect(plainCheckLabel({ executable: "sh", args: ["-c", "grep -q x y", "sh", "x", "y"] })).toBeUndefined();
  });
});
