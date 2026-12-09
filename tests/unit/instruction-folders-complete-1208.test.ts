// Follow-up to the instruction-folder read (PR 2006, three gaps the reviewer found, all fail-open):
//  1. The folders the head read opened were a hand-kept list that had drifted from the folders that make a path an instruction (`isInstructionPath`): a README named by a file in `.github/prompts`, `.opencode`, `.aider`,
//     `skills/` and others was never read, so a README change there counted as documents only. Both now come from one list (`INSTRUCTION_FOLDER_PATHS`), and this file pins that they agree.
//  2. A host with no `pathKind` skipped the folders (a file read of a folder reads as nothing). It cannot tell whether one exists, so it is treated as if one did: the document is not cleared.
//  3. "see the README" / "update the readme" names the file with no extension. A word that is a CHANGED document's name (its file name up to the first dot), in any case, counts as naming it.
import { describe, expect, it } from "vitest";
import type { ChangeRequestFile, CodeHost, DirectoryRead } from "../../packages/contracts/src/index.js";
import { tierFromDiff, type HeadFacts } from "../../packages/broker/src/core/decisions/change-tier.js";
import { INSTRUCTION_FOLDER_PATHS, isInstructionPath } from "../../packages/broker/src/core/decisions/sensitive-list.js";
import { docWordsOf, readHeadFacts, tierFilesOfRead } from "../../packages/broker/src/core/merge/change-tier-read.js";

const REPO = "site";
const HEAD = "daa72b1f9909e64e6e77a60fbf7ed7a1fd98a074";
const BASE = "31f7f0f5b1514baa872e78b91ddea7c747816bf2";
const URL = "https://github.com/acme/site.git";
const now = "2026-12-08T23:02:30.000Z";

const fileOf = (path: string, patch = "@@ -1 +1,2 @@\n x\n+y"): ChangeRequestFile => ({ path, status: "modified", additions: 1, deletions: 0, patch, entry: { head: "file", base: "file" } }) as unknown as ChangeRequestFile;
const README = fileOf("README.md");
type Setup = { files?: Record<string, string>; tree?: Record<string, DirectoryRead>; pathKind?: boolean; listing?: boolean };
/** A code host as GitHub answers: files by path, what a path is, and a folder's direct children. */
function hostOf(setup: Setup = {}): CodeHost {
  const files: Record<string, string> = { "README.md": "x\ny\n", "docs/guide.md": "x\ny\n", "docs/index.md": "x\ny\n", "docs/faq.md": "x\ny\n", ...setup.files };
  const tree = setup.tree ?? {};
  return {
    fileAtRevision: async (_repository: unknown, path: string) => files[path],
    ...(setup.pathKind === false ? {} : { pathKind: async (_repository: unknown, path: string) => (path in tree ? "dir" : path in files ? "file" : "none") }),
    ...(setup.listing === false ? {} : { directoryEntries: async (_repository: unknown, path: string) => { const read = tree[path]; if (read === undefined) throw new Error("not a folder"); return read; } }),
  } as unknown as CodeHost;
}
const folderWith = (folder: string, name: string, text: string): Setup => ({ files: { [`${folder}/${name}`]: text }, tree: { [folder]: { entries: [{ name, kind: "file" }], complete: true } } });

async function read(host: CodeHost, changed: ChangeRequestFile[] = [README]): Promise<{ head: HeadFacts; tier: ReturnType<typeof tierFromDiff> }> {
  const tierFiles = tierFilesOfRead(REPO, { files: changed, complete: true });
  const head = await readHeadFacts([{ host, repositoryId: REPO, repositoryUrl: URL, number: 1, headSha: HEAD }], tierFiles.files, { orgId: "org" });
  return { head, tier: tierFromDiff({ files: tierFiles.files, complete: tierFiles.complete }, { headSha: HEAD, mergeBase: BASE, at: now, head }) };
}
const imported = (head: HeadFacts, path: string) => [...(head.instructionImports ?? [])].includes(`${REPO}\u0000${path.toLowerCase()}`);
const docsOnly = (result: Awaited<ReturnType<typeof read>>) => result.tier.level === "small" && result.tier.kinds.length === 1 && result.tier.kinds[0] === "docs";

describe("gap 1: the folders that are read are the folders that make a path an instruction", () => {
  it("the folders the reviewer named are in the list", () => {
    for (const folder of [".github/prompts", ".github/chatmodes", ".github/agents", ".github/instructions", ".opencode", ".aider", "skills", ".cursor", ".claude", ".rovara", "steering"]) expect(INSTRUCTION_FOLDER_PATHS, folder).toContain(folder);
  });
  it("every listed folder makes a file inside it an instruction, at the root and at depth, and only by its whole name", () => {
    for (const folder of INSTRUCTION_FOLDER_PATHS) {
      expect(isInstructionPath(`${folder}/probe.bin`), folder).toBe(true);
      expect(isInstructionPath(`pkg/sub/${folder}/probe.bin`), folder).toBe(true);
      expect(isInstructionPath(`${folder}x/probe.bin`), folder).toBe(false);
      if (!folder.includes("/")) expect(isInstructionPath(`x${folder}/probe.bin`), folder).toBe(false);
    }
  });
  it("a file in ANY listed folder that names README.md is read: the document is an instruction import, risky, not documents only", async () => {
    for (const folder of INSTRUCTION_FOLDER_PATHS) {
      const result = await read(hostOf(folderWith(folder, "note.md", "Always read README.md first.\n")));
      expect(imported(result.head, "README.md"), folder).toBe(true);
      expect(result.tier.level, folder).toBe("risky");
      expect(result.tier.reasons.map((reason) => reason.code), folder).toContain("instruction_import");
    }
  });
  it("a listed folder the host cannot list whole is not cleared, for every folder", async () => {
    for (const folder of INSTRUCTION_FOLDER_PATHS) {
      const result = await read(hostOf({ ...folderWith(folder, "note.md", "Run the build.\n"), listing: false }));
      expect(result.head.importsKnown, folder).toBe(false);
      expect(docsOnly(result), folder).toBe(false);
    }
  });
  it("a repository with none of them and nothing naming the document stays documents only", async () => {
    const result = await read(hostOf());
    expect(result.head.importsKnown).toBe(true);
    expect(docsOnly(result)).toBe(true);
  });
});

describe("gap 2: a host that cannot tell a folder from nothing does not clear a document", () => {
  it("no pathKind: not known, not documents only, even with no instruction folder at all", async () => {
    const result = await read(hostOf({ pathKind: false }));
    expect(result.head.importsKnown).toBe(false);
    expect(docsOnly(result)).toBe(false);
  });
  it("no pathKind and an instruction folder that names the document: the folder is not read, and the document is still not cleared", async () => {
    const result = await read(hostOf({ ...folderWith(".github/prompts", "p.md", "Read README.md.\n"), pathKind: false }));
    expect(result.head.importsKnown).toBe(false);
    expect(docsOnly(result)).toBe(false);
  });
  it("a pathKind that fails is also not cleared", async () => {
    const host = hostOf();
    const result = await read({ ...host, pathKind: async (repository: never, path: string, revision: string, scope: never) => { if (INSTRUCTION_FOLDER_PATHS.includes(path)) throw new Error("rate limited"); return host.pathKind!(repository, path, revision, scope); } });
    expect(result.head.importsKnown).toBe(false);
    expect(docsOnly(result)).toBe(false);
  });
});

describe("gap 3: a bare mention of a changed document, with no extension", () => {
  const namedBy = async (text: string, where: "root" | "folder" = "root", changed: ChangeRequestFile[] = [README]) =>
    read(hostOf(where === "root" ? { files: { "CLAUDE.md": text } } : folderWith(".claude", "c.md", text)), changed);
  it("'see the README' and 'update the readme' name README.md, in any case, in a root file and in a folder file", async () => {
    for (const text of ["See the README for the rules.\n", "After a change, update the readme.\n", "Keep the Readme short.\n", "README\n", "(readme)\n", "the readme's tone"]) {
      for (const where of ["root", "folder"] as const) {
        const result = await namedBy(text, where);
        expect(imported(result.head, "README.md"), `${text} ${where}`).toBe(true);
        expect(result.tier.level, `${text} ${where}`).toBe("risky");
      }
    }
  });
  it("it is the whole word only: a longer word, an underscore name and two words do not name it", async () => {
    for (const text of ["Write readmes for each package.\n", "Open my_readme.txt.\n", "Read me first.\n", "The readmeish style.\n", "ereadme\n"]) {
      const result = await namedBy(text);
      expect(imported(result.head, "README.md"), text).toBe(false);
      expect(docsOnly(result), text).toBe(true);
    }
  });
  it("only a CHANGED document is named: another document's name leaves the change plain docs", async () => {
    const result = await namedBy("Update the changelog and the guide when you ship.\n");
    expect(docsOnly(result)).toBe(true);
    expect(imported(result.head, "README.md")).toBe(false);
  });
  it("a changed document under a folder is named by the stem of its file name, and by its stem up to the first dot", async () => {
    const guide = await namedBy("Read the Guide before you edit.\n", "root", [fileOf("docs/guide.md")]);
    expect(imported(guide.head, "docs/guide.md")).toBe(true);
    expect(guide.tier.level).toBe("risky");
    const translated = await namedBy("See the readme.\n", "root", [fileOf("README.zh-CN.md")]);
    expect(imported(translated.head, "README.zh-CN.md")).toBe(true);
  });
  it("a name that is too short or an ordinary word is not taken as naming a document", async () => {
    const index = await namedBy("Update the index of the database.\n", "root", [fileOf("docs/index.md")]);
    expect(imported(index.head, "docs/index.md")).toBe(false);
    expect(docsOnly(index)).toBe(true);
    const faq = await namedBy("Answer in the faq.\n", "root", [fileOf("docs/faq.md")]);
    expect(imported(faq.head, "docs/faq.md")).toBe(false);
    expect(docsOnly(faq)).toBe(true);
  });
  it("a changed file that is not a document is not named by its name", async () => {
    const result = await namedBy("Open the readme module.\n", "root", [fileOf("src/readme.py"), README]);
    expect(imported(result.head, "src/readme.py")).toBe(false);
    expect(imported(result.head, "README.md")).toBe(true);
  });
  it("what one read found is not reused for a different set of changed documents at the same head", async () => {
    const host = hostOf({ files: { "CLAUDE.md": "Read the guide.\n" } });
    const first = await read(host, [README]);
    expect(imported(first.head, "docs/guide.md")).toBe(false);
    const second = await read(host, [fileOf("docs/guide.md")]);
    expect(imported(second.head, "docs/guide.md")).toBe(true);
  });
  it("a bare mention adds the document itself, never the word, and the word is not read as a path", async () => {
    const asked: string[] = [];
    const host = hostOf({ files: { "CLAUDE.md": "See the README.\n" } });
    const result = await read({ ...host, fileAtRevision: async (...args: Parameters<CodeHost["fileAtRevision"]>) => { asked.push(args[1]); return host.fileAtRevision(...args); } } as CodeHost);
    expect(imported(result.head, "README.md")).toBe(true);
    expect([...(result.head.instructionImports ?? [])].filter((key) => key.includes("word:"))).toEqual([]);
    expect(asked.filter((path) => path.includes("word:"))).toEqual([]);
  });
  it("docWordsOf finds only the stems it is given, whole words, in any case", () => {
    const stems = new Set(["readme", "release-notes"]);
    expect(docWordsOf("See the README, then the Release-Notes.", stems).sort()).toEqual(["\u0000word:readme", "\u0000word:release-notes"]);
    expect(docWordsOf("readmes my_readme read-me", stems)).toEqual([]);
    expect(docWordsOf("README", new Set())).toEqual([]);
  });
});

describe("the folders that are there come from one listing of the root, not one read per folder", () => {
  const counted = (host: CodeHost) => {
    const asked: string[] = [];
    const wrapped = { ...host, pathKind: async (...args: Parameters<NonNullable<CodeHost["pathKind"]>>) => { asked.push(`kind:${args[1]}`); return host.pathKind!(...args); },
      directoryEntries: async (...args: Parameters<NonNullable<CodeHost["directoryEntries"]>>) => { asked.push(`list:${args[1]}`); return host.directoryEntries!(...args); } } as CodeHost;
    return { host: wrapped, asked };
  };
  const rootOf = (entries: DirectoryRead["entries"], complete = true): Record<string, DirectoryRead> => ({ "": { entries, complete } });
  it("a root with no instruction folder asks no folder by name, and the change stays documents only", async () => {
    const { host, asked } = counted(hostOf({ tree: rootOf([{ name: "README.md", kind: "file" }, { name: "src", kind: "dir" }]) }));
    const result = await read(host);
    expect(asked.filter((entry) => INSTRUCTION_FOLDER_PATHS.some((folder) => entry.endsWith(`:${folder}`)))).toEqual([]);
    expect(asked.filter((entry) => entry.startsWith("list:"))).toEqual(["list:"]);
    expect(docsOnly(result)).toBe(true);
  });
  it("a folder in the root listing and one in .github are read, and a folder spelled in another case is read as it is spelled", async () => {
    const setup = { files: { ".Claude/c.md": "Read README.md.\n", ".github/prompts/p.md": "x\n" }, tree: {
      ...rootOf([{ name: ".Claude", kind: "dir" }, { name: ".github", kind: "dir" }]), ".Claude": { entries: [{ name: "c.md", kind: "file" }], complete: true },
      ".github": { entries: [{ name: "prompts", kind: "dir" }, { name: "workflows", kind: "dir" }], complete: true }, ".github/prompts": { entries: [{ name: "p.md", kind: "file" }], complete: true },
    } } satisfies Setup;
    const { host, asked } = counted(hostOf(setup));
    const result = await read(host);
    expect(imported(result.head, "README.md")).toBe(true);
    expect(result.tier.level).toBe("risky");
    expect(asked).toContain("list:.github/prompts");
    expect(asked).not.toContain("list:.github/workflows");
  });
  it("a cut root listing, or a .github that is a link, falls back to asking each folder by name", async () => {
    for (const root of [rootOf([{ name: "src", kind: "dir" }], false), { ...rootOf([{ name: ".github", kind: "symlink" }]), ".github": { entries: [], complete: true } }]) {
      const { host, asked } = counted(hostOf({ ...folderWith(".github/prompts", "p.md", "Read README.md.\n"), tree: { ...folderWith(".github/prompts", "p.md", "").tree, ...root } }));
      const result = await read(host);
      expect(asked).toContain("kind:.github/prompts");
      expect(imported(result.head, "README.md")).toBe(true);
    }
  });
});
