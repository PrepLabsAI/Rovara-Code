// The wiki builder's file tools never open, list, find or search a secret-shaped file (a `.env`, a key, a credentials file, a folder called `secrets`; the one definition is the contracts' `secretShapedSegments`, the same
// one the answer service uses). The model session has only read, grep, find and ls, over a whole checkout; before this, only its prompt and the store-time redaction stood between it and a `.env`.
//
// Three walls, none of which reads a file's meaning:
//   1. The target is judged where the kernel will open it: its real path (links followed, `~` refused, nothing outside the workspace), so a link to a `.env` is the `.env`. In the task's container the same rule is the file-ops
//      helper's own (`refuseSecretNames`, sandbox-file-ops.ts), which also leaves secret names out of a listing, a glob and a search.
//   2. What a listing, a find or a search shows is filtered again here, and the filter fails closed: a line whose path has ANY reading as a secret is dropped, and so is a line that cannot be read as a path at all.
//   3. A file that is a private key block is refused whatever its name.
// A refused path says the same words as a path that is not there (no oracle for which names exist).
import { realpath, stat } from "node:fs/promises";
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

/** The text of a listing, a find or a search with the lines that name a secret taken out. Fails closed: a grep line with ANY reading as a secret path, and any line it cannot read, is dropped. */
function withoutSecretLines(tool: string, text: string, searchRoot: string, cwd: string): string {
  const { body, notice } = splitNotice(text);
  const secret = (relativePath: string): boolean => isSecretPath(resolve(searchRoot, relativePath), cwd);
  const keep = (line: string): boolean => {
    if (line.trim() === "") return false;
    if (tool === "grep") {
      const candidates = grepPathCandidates(line);
      return candidates.length > 0 && !candidates.some(secret);
    }
    return !secret(line.replace(/\/$/u, ""));
  };
  const lines = body.split("\n").filter(keep);
  // A search or listing that had nothing but secrets reads as one that found nothing.
  if (lines.length === 0) return tool === "grep" ? "No matches found" : tool === "find" ? "No files found matching pattern" : "(empty directory)";
  return lines.join("\n") + notice;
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
        const result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
        const texts = result.content.map((part) => (part.type === "text" ? part.text : ""));
        if (tool.name === "read") {
          if (texts.some((text) => holdsPrivateKeyBlock(text))) throw notFound();
          return result;
        }
        // A search of one file was judged above by that file's own name and real path; a listing, a find or a search of a folder is filtered line by line.
        const isFolder = (await stat(searchRoot).catch(() => undefined))?.isDirectory() === true;
        if (!isFolder) return result;
        return { ...result, content: result.content.map((part) => (part.type === "text" ? { ...part, text: withoutSecretLines(tool.name, part.text, searchRoot, cwd) } : part)) };
      },
    } as ToolDefinition;
  });
}
