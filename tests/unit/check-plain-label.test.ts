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

  // G1204-68: the check the planner writes for "the file's last line is this text".
  it("names the awk last-line check by the file and the line", () => {
    const awk = (line: string, file = "README.md") => ({ executable: "awk", args: [`END{exit $0=="${line}"?0:1}`, file] });
    expect(plainCheckLabel(awk("Beta check Quick 1204b."))).toBe('README.md ends with the line "Beta check Quick 1204b."');
    expect(plainCheckLabel(awk("x", "docs/guide.md"))).toBe('docs/guide.md ends with the line "x"');
    const long = plainCheckLabel(awk(`${"long ".repeat(40)}end`))!;
    expect(long.startsWith('README.md ends with the line "long long')).toBe(true);
    expect(long.endsWith('…"')).toBe(true);
    expect(Array.from(long).length).toBeLessThan(100);
  });

  it("gives no plain name to any other awk, so it keeps its own command", () => {
    const unnamed = (command: { executable: string; args: string[] }) => expect(plainCheckLabel(command), JSON.stringify(command)).toBeUndefined();
    const program = 'END{exit $0=="x"?0:1}';
    unnamed({ executable: "awk", args: [program] }); // no file
    unnamed({ executable: "awk", args: [program, "README.md", "other.md"] }); // two files
    unnamed({ executable: "awk", args: ["-F:", program, "README.md"] }); // an option
    unnamed({ executable: "awk", args: [program, "-v"] });
    unnamed({ executable: "awk", args: [program, "x=1"] }); // a variable assignment is not a file
    unnamed({ executable: "awk", args: [program, ""] });
    unnamed({ executable: "gawk", args: [program, "README.md"] });
    unnamed({ executable: "sh", args: ["-c", `awk '${program}' README.md`] });
    unnamed({ executable: "awk", args: ['END{exit $0=="x"?1:0}', "README.md"] }); // the opposite test
    unnamed({ executable: "awk", args: ['END{exit $0=="x"?0:1} {print}', "README.md"] }); // more program than the comparison
    unnamed({ executable: "awk", args: ['END{exit $1=="x"?0:1}', "README.md"] }); // a field, not the line
    unnamed({ executable: "awk", args: ['END{exit $0=="x"?0:1}\n', "README.md"] });
    unnamed({ executable: "awk", args: ['END{exit $0=="a\\"b"?0:1}', "README.md"] }); // an escaped quote: the text is not what it reads like
    unnamed({ executable: "awk", args: ['END{exit $0=="a\\nb"?0:1}', "README.md"] }); // an awk escape
    unnamed({ executable: "awk", args: ['/x/{exit 0} END{exit 1}', "README.md"] });
    // Text the label could not show as awk reads it: a tab, a line break, an invisible character, a doubled or edge space (a label that read "a b" for a check of "a<tab>b" would mislead), or such a file name.
    for (const line of ["a\tb", "a\nb", "a\u202Eb\u200Dc", "a  b", " a", "a "]) unnamed({ executable: "awk", args: [`END{exit $0=="${line}"?0:1}`, "README.md"] });
    unnamed({ executable: "awk", args: [program, "READ\nME.md"] });
    unnamed({ executable: "awk", args: [program, "READ\u200BME.md"] });
  });

  it("has no plain name for any other command, so it keeps its own line", () => {
    expect(plainCheckLabel({ executable: "npm", args: ["test"] })).toBeUndefined();
    expect(plainCheckLabel({ executable: "git", args: ["diff", "--quiet"] })).toBeUndefined();
    expect(plainCheckLabel({ executable: "git", args: ["log", "--name-only", "$ROVARA_BASE_SHA"] })).toBeUndefined();
    expect(plainCheckLabel({ executable: "sh", args: ["-c", "grep -q x y", "sh", "x", "y"] })).toBeUndefined();
  });
});

// G1204-103: a fixed-string grep of one file reads as what it checks, not as the command.
describe("plainCheckLabel of a fixed-string grep", () => {
  it("names a whole-line grep by the file and the line, a plain fixed-string grep by the text", () => {
    expect(plainCheckLabel({ executable: "grep", args: ["-qxF", "# sample-agent-py", "README.md"] })).toBe('README.md has the line "# sample-agent-py"');
    expect(plainCheckLabel({ executable: "grep", args: ["-q", "-x", "-F", "--", "# sample-agent-py", "README.md"] })).toBe('README.md has the line "# sample-agent-py"');
    expect(plainCheckLabel({ executable: "grep", args: ["-qF", "Beta check", "docs/a.md"] })).toBe('docs/a.md contains "Beta check"');
    expect(plainCheckLabel({ executable: "grep", args: ["-F", "--", "-dash first", "a.md"] })).toBe('a.md contains "-dash first"');
  });

  it("keeps the command as the name for any grep it cannot say exactly", () => {
    const unnamed = (args: string[]) => expect(plainCheckLabel({ executable: "grep", args }), args.join(" ")).toBeUndefined();
    unnamed(["-q", "needle", "README.md"]); // a pattern, not a fixed string
    unnamed(["-qxF", "a", "b.md", "c.md"]); // two files
    unnamed(["-rqF", "a", "."]); // another option
    unnamed(["-qF", "-v", "a", "b.md"]);
    unnamed(["-qF", "-needle", "b.md"]); // a text that starts with a dash and no `--`
    unnamed(["-qF", "", "b.md"]);
    unnamed(["-qF", "two  spaces", "b.md"]); // the label would read differently from what grep gets
    unnamed(["-qF", "a", "-b.md"]);
  });
});
