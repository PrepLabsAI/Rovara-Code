// The wiki builder's file tools never open, list, find or search a secret-shaped file (a `.env`, a key, a credentials file, a folder called `secrets`; the one definition is the contracts' `secretShapedSegments`, the same
// one the answer service uses). The model session has only read, grep, find and ls, over a whole checkout; before this, only its prompt and the store-time redaction stood between it and a `.env`.
//
// Three walls, none of which reads a file's meaning:
//   1. The target is judged where the kernel will open it: its real path (links followed, `~` refused, nothing outside the workspace), so a link to a `.env` is the `.env`. In the task's container the same rule is the file-ops
//      helper's own (`refuseSecretNames`, sandbox-file-ops.ts), which also leaves secret names out of a listing, a glob and a search.
//   2. What a listing, a find or a search shows is filtered again here, and the filter fails closed: a line whose path has ANY reading as a secret is dropped, and so is a line that cannot be read as a path at all.
//   3. A file that is a private key block is refused whatever its name.
// A refused path says the same words as a path that is not there (no oracle for which names exist).
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { holdsPrivateKeyBlock, secretShapedSegments } from "@agentx/contracts";

const GUARDED = new Set(["read", "grep", "find", "ls"]);

/** Whether the path (absolute, or relative to `cwd`) names a secret inside the workspace. A repository is judged from its own root: `repo/<name>/` is not part of the name. */
export function isSecretPath(path: string, cwd: string): boolean {
  const stripped = path.startsWith("@") ? path.slice(1) : path;
  const inside = relative(cwd, isAbsolute(stripped) ? stripped : resolve(cwd, stripped));
  const parts = inside.split(sep).filter((part) => part !== "" && part !== ".");
  return secretShapedSegments(parts[0] === "repo" ? parts.slice(2) : parts);
}

const isInside = (root: string, path: string): boolean => { const inside = relative(root, path); return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside)); };

/**
 * Why a target may not be used, or undefined when it may. The path is judged by the name the model typed AND by where it really leads (links followed): a target outside the workspace, or whose real path is secret-shaped, is refused.
 * A `~` is refused (Pi expands it to the home folder). A path that does not exist is left to the tool, which says so itself.
 */
async function refusal(given: string, base: string, cwd: string): Promise<boolean> {
  const typed = given.startsWith("@") ? given.slice(1) : given;
  if (typed.startsWith("~")) return true;
  const lexical = resolve(base, typed);
  if (!isInside(resolve(cwd), lexical) || isSecretPath(lexical, cwd)) return true;
  let real: string;
  let realCwd: string;
  try { realCwd = await realpath(cwd); } catch { realCwd = resolve(cwd); }
  try { real = await realpath(lexical); } catch { return false; }
  return !isInside(realCwd, real) || isSecretPath(real, realCwd);
}

/** A trailing notice block of Pi's tools (`\n\n[...]`), which is not a path. */
function splitNotice(text: string): { body: string; notice: string } {
  const at = text.lastIndexOf("\n\n[");
  return at >= 0 && text.trimEnd().endsWith("]") ? { body: text.slice(0, at), notice: text.slice(at) } : { body: text, notice: "" };
}

/** Every way a grep line can be split into `path`, a `:` or `-`, a line number, the same mark and a space. A line with none is not one this filter can read. */
function grepPathCandidates(line: string): string[] {
  return [...line.matchAll(/[:-]\d+[:-] /gu)].map((found) => line.slice(0, found.index));
}

/** Whether a file holds a private key block (a key with a harmless name). A file that cannot be read or is very large is judged by its name alone. */
async function holdsKey(path: string): Promise<boolean> {
  try {
    if ((await stat(path)).size > 8 * 1024 * 1024) return false;
    return holdsPrivateKeyBlock((await readFile(path)).toString("utf8"));
  } catch { return false; }
}

/** For each reading of a grep line's path, whether that path is a file holding a private key block. */
async function keyFilesOf(body: string, searchRoot: string): Promise<Map<string, boolean>> {
  const keyFiles = new Map<string, boolean>();
  for (const line of body.split("\n")) for (const candidate of grepPathCandidates(line)) if (!keyFiles.has(candidate)) keyFiles.set(candidate, await holdsKey(resolve(searchRoot, candidate)));
  return keyFiles;
}

/** The text of a listing, a find or a search with the lines that name a secret taken out. Fails closed: a grep line with ANY reading as a secret path (or as a file holding a private key), and any line it cannot read, is dropped. */
async function withoutSecretLines(tool: string, text: string, searchRoot: string, cwd: string): Promise<string> {
  const { body, notice } = splitNotice(text);
  const secret = (relativePath: string): boolean => isSecretPath(resolve(searchRoot, relativePath), cwd);
  // The files a search matched that hold a private key block, found once per file.
  const keyFiles = tool === "grep" ? await keyFilesOf(body, searchRoot) : new Map<string, boolean>();
  const keep = (line: string): boolean => {
    if (line.trim() === "") return false;
    if (tool === "grep") {
      const candidates = grepPathCandidates(line);
      return candidates.length > 0 && !candidates.some((candidate) => secret(candidate) || keyFiles.get(candidate) === true);
    }
    return !secret(line.replace(/\/$/u, ""));
  };
  const lines = body.split("\n").filter(keep);
  // A search or listing that had nothing but secrets reads as one that found nothing.
  if (lines.length === 0) return tool === "grep" ? "No matches found" : tool === "find" ? "No files found matching pattern" : "(empty directory)";
  return lines.join("\n") + notice;
}

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

/** What the model is shown of a tool's answer: a read of a private key is refused, and a listing, find or search of a folder is filtered line by line (a search of one file was judged above by its own name and real path). */
async function guardedResult(tool: string, result: ToolResult, searchRoot: string, cwd: string, notFound: () => Error): Promise<ToolResult> {
  if (tool === "read") {
    if (result.content.some((part) => part.type === "text" && holdsPrivateKeyBlock(part.text))) throw notFound();
    return result;
  }
  if ((await stat(searchRoot).catch(() => undefined))?.isDirectory() !== true) return result;
  const content = await Promise.all(result.content.map(async (part) => (part.type === "text" ? { ...part, text: await withoutSecretLines(tool, part.text, searchRoot, cwd) } : part)));
  return { ...result, content };
}

/** The file tools of a wiki build session, each refusing and filtering secret-shaped paths. Tools other than read, grep, find and ls pass through unchanged. */
export function secretSafeFileTools(tools: readonly ToolDefinition[], cwd: string): ToolDefinition[] {
  return tools.map((tool) => {
    if (!GUARDED.has(tool.name)) return tool;
    return {
      ...tool,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const input = params as { path?: unknown };
        const base = (ctx as { cwd?: string } | undefined)?.cwd ?? cwd;
        const given = typeof input.path === "string" && input.path !== "" ? input.path : ".";
        const notFound = (): Error => new Error(tool.name === "read" ? `File not found: ${given}` : `Path not found: ${resolve(base, given.startsWith("@") ? given.slice(1) : given)}`);
        if (await refusal(given, base, cwd)) throw notFound();
        const searchRoot = resolve(base, given.startsWith("@") ? given.slice(1) : given);
        if (tool.name === "grep" && await holdsKey(searchRoot)) throw notFound();
        const result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
        return await guardedResult(tool.name, result, searchRoot, cwd, notFound);
      },
    } as ToolDefinition;
  });
}
