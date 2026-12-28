// OP-RULES 1227 (D): a tightening of an older hole. "The README command works: running npm start serves the app on port 3000" read as about a file's text (no word of the behaviour list in it) and was Proven by reading a file, in a docs-only change
// with an untagged plan and no review at all. The words that say what a program DOES (works, serves, prints, rejects, limits, accepts, allows, locks ...) are now behaviour words, and the whole requirement is read, not only the first 300
// characters. Texts are made up. Each group names what it kills.
import { describe, expect, it } from "vitest";
import { requirementIsAboutFileText, requirementIsAboutFileTextBeyondNames, textRequirementFiles } from "@agentx/contracts";
import { build } from "../../support/file-text-world-1227.js";

// Said as behaviour now: each holds a word that says what a program does.
const BEHAVIOUR = [
  "The README command works: running npm start serves the app on port 3000.",
  "Running the install command prints the usage text.",
  "The service rejects a fourth attempt, as described in docs/limits.md.",
  "The login form locks the account.",
  "The CLI outputs the version and exits.",
  "The gateway accepts a token and redirects to the home screen.",
  "Each user is limited to three attempts per hour.",
  "The upload allows files up to ten megabytes.",
  "The service validates the signature.",
  "A document that works offline is served from the cache.",
  "The cache is working again.",
  "The tool is serving the docs locally.",
  "The tool is printing a progress bar.",
  "Empty names are rejected.",
  "The free plan limits uploads to ten files.",
  "The old address redirects to the new one.",
  "The account stays locked.",
];
// Honest document rows: still read as text (no word of what a program does).
const DOCUMENT = [
  "The README has a section titled Contributing.",
  "README.md has a Troubleshooting section with three bullets.",
  "The bullets cover the Node version, running the tests, and the require path for greet.",
  "The existing README content stays as it is, including the title and the command block.",
  "The README explains how to start the app.",
  "The CHANGELOG has an entry for version 2.1.0.",
  // A word inside a file's own name says nothing of what a program does.
  "docs/limits.md names the three plans.",
];

describe("the words of what a program does are behaviour words", () => {
  // Kills: any of the new words dropped from the list (each text has one of them and no other behaviour word).
  it.each(BEHAVIOUR)("%s: read as behaviour", (text) => {
    expect(requirementIsAboutFileText(text)).toBe(false);
  });

  // Kills: a word added that costs an honest document row (the replay of 483 plan texts lost none).
  it.each(DOCUMENT)("%s: still read as text", (text) => {
    expect(requirementIsAboutFileText(text)).toBe(true);
  });

  // Kills: these words put in the shared list: a row about a comment then stopped being a text row, was read as an implementation detail, and its parent became Proven while the row itself was still unproven.
  it.each([
    ["The docstring in src/main/java/Echo.java lists the formats it accepts.", "src/main/java/Echo.java"],
    ["A comment in src/lock.ts covers how the parser works.", "src/lock.ts"],
    ["A comment in src/lock.ts covers the lock order.", "src/lock.ts"],
    ["The constant MAX_TRIES in src/limits.ts holds the limit.", "src/limits.ts"],
  ])("%s: still a requirement about the text of that file, which decides its parent", (text, file) => {
    expect(textRequirementFiles(text)).toEqual([file]);
  });

  // Kills: an honest row about a document refused even after its text review confirmed and passed it.
  it.each(["README.md lists the limits of the free plan.", "The README has a How it works section.", "The CHANGELOG has an entry about the lock file."])("%s: not proven by the words alone, but a passed text review may prove it", (text) => {
    expect(requirementIsAboutFileText(text)).toBe(false);
    expect(build(text, "none").status).not.toBe("proven");
    expect(requirementIsAboutFileTextBeyondNames(text)).toBe(true);
    expect(build(text, "confirmed").status).toBe("proven");
  });

  // Kills: a page of the product, or a second sentence, lifted by a text review (and the document read anywhere but at the start of the sentence).
  it.each([
    "The wiki has a user picker.", "The guide answers a user in under two seconds.", "The docs has a route for each user.",
    "The README has a section for each endpoint; the endpoint refuses a bad token.", "The endpoint README has a badge.",
  ])("%s: a passed text review does not lift it", (text) => {
    expect(requirementIsAboutFileTextBeyondNames(text)).toBe(false);
  });

  // Kills: the words applied inside a quotation (the text a file must hold is quoted, whatever it says).
  it("a word inside quoted text is the file's text, not what a program does", () => {
    expect(requirementIsAboutFileText('The README has a line "The service works offline and prints the version".')).toBe(true);
  });
});

// The document rows that are Proven by reading the file in this shape (checked against the code before this change as well).
const PROVEN_DOCUMENT = [
  "The README has a section titled Contributing.",
  "README.md has a Troubleshooting section with three bullets.",
  "The existing README content stays as it is, including the title and the command block.",
  "The README explains how to start the app.",
  "README.md has a section that lists the contributors.",
];

describe("through the proof table and the summary", () => {
  // Kills: the older hole itself: a docs-only change, an untagged plan, no review at all: the table proves it by reading the file and the summary used to say Proven.
  it("The README command works: running npm start serves the app on port 3000: Proven by the table's reading, not proven in the summary any surface reads", () => {
    const built = build(BEHAVIOUR[0]!, "none", null, true);
    expect(built.row.result).toBe("proven");
    expect(built.row.basis).toBe("file_content");
    expect(built.status).toBe("not_proven");
  });

  // Kills: any of these becoming Proven by reading in the same shape.
  it.each(BEHAVIOUR)("%s: not proven in a docs-only change with an untagged plan and no review", (text) => {
    expect(build(text, "none", null, true).status).not.toBe("proven");
  });

  // Kills: the words' reading changing a requirement about a document's text: with the same untagged docs-only shape it is still Proven.
  it.each(PROVEN_DOCUMENT)("%s: still Proven by reading the file", (text) => {
    expect(build(text, "none", null, true).status).toBe("proven");
  });

  // Kills: a confirmed, passed review lifting a program's own behaviour: the document is not the subject, so the review's word does not lift it (rule B).
  it.each(BEHAVIOUR)("%s: a confirmed, passed text review does not lift it", (text) => {
    expect(build(text, "confirmed").status).not.toBe("proven");
  });

  // Kills: the requirement cut to 300 characters before the words are read: a behaviour word after the cut was missed, and the row stayed Proven by reading.
  describe("the whole requirement is read, not its first 300 characters", () => {
    const LEAD = "README.md has a section that lists the contributors, the maintainers and the license, in this order, with one line for each person and one line for each group, and nothing else in between, as the project has always done it, in plain words for the reader, with the title first and the date last, and a blank line between the groups so the page stays easy to read. ";
    const TAIL = "The documented command works and prints the version.";
    it("the lead alone is a document row; a behaviour word after character 300 makes it behaviour", () => {
      expect(LEAD.length).toBeGreaterThan(300);
      const long = `${LEAD}${TAIL}`;
      expect(long.indexOf("works")).toBeGreaterThan(300);
      expect(build(LEAD.trim(), "none", null, true).status).toBe("proven");
      expect(build(long, "none", null, true).status).not.toBe("proven");
    });
    // Kills: reading the whole text ONLY (a loosening): the cut text reads as behaviour ("pull requests" is a document's thing only when a document word is near, and the document word comes after character 300), so the row stays not proven.
    it("a document word only after character 300 does not turn a row the cut text reads as behaviour into a document row", () => {
      const lead = "The maintainers, the contributors and the founders are named in one clear order, with one name for each person and one name for each group, and the rules for pull requests are mentioned next to them, as it has always been done, for the reader, with the oldest first and the newest last, and a blank line between the groups so everything stays easy on the eye. ";
      const long = `${lead}All of it is in README.md.`;
      expect(lead.length).toBeGreaterThan(300);
      expect(requirementIsAboutFileText(long.slice(0, 300))).toBe(false);
      expect(requirementIsAboutFileText(long)).toBe(true);
      expect(build(long, "none", null, true).status).not.toBe("proven");
    });
    // Kills: reading the whole text ONLY: a long document row with no behaviour word stays a document row.
    it("a long document row with no behaviour word stays Proven", () => {
      expect(build(`${LEAD}${LEAD.trim()}`, "none", null, true).status).toBe("proven");
    });
  });
});

describe("old against new words, over generated sentences", () => {
  it("a sentence with one of the new words is never text; a document sentence with none of them keeps its reading", () => {
    let state = 1227;
    const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const NEW = /\b(?:works?|working|serves?|serving|prints?|printing|outputs?|rejects?|rejected|limits?|limited|accepts?|redirects?|allows?|validates?|locks?|locked)\b/iu;
    const SUBJECTS = ["The README", "README.md", "The CHANGELOG", "CONTRIBUTING.md", "docs/guide.md"];
    const PARTS = ["has a section titled Setup", "lists the contributors", "explains how to start the app", "names the license", "contains a table of the options", "works offline", "prints the version", "rejects empty input", "serves the docs", "is limited to ten lines", "accepts a title", "allows a longer title", "validates the front matter", "locks the page"];
    const TAILS = ["", " and the title stays as it is.", ", with one bullet for each person.", " in plain words."];
    let withNew = 0, without = 0, textBefore = 0;
    for (let at = 0; at < 4000; at += 1) {
      const text = `${pick(SUBJECTS)} ${pick(PARTS)}${pick(TAILS)}`;
      const reads = requirementIsAboutFileText(text);
      if (NEW.test(text)) { withNew += 1; expect(reads, text).toBe(false); } else { without += 1; if (reads) textBefore += 1; }
    }
    expect(withNew).toBeGreaterThan(500);
    expect(without).toBeGreaterThan(500);
    expect(textBefore).toBeGreaterThan(100);
  });
});
