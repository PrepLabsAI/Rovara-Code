// The wiki builder's file tools never open, list, find or search a secret-shaped file (a `.env`, a key, a credentials file, a folder called `secrets`; the one definition is the contracts' `secretShapedSegments`, the same
// one the answer service uses). The model session has only read, grep, find and ls, over a whole checkout; before this, only its prompt and the store-time redaction stood between it and a `.env`. A refused path says the same
// words as a path that is not there (no oracle for which names exist), and a listing, a find or a search shows the other files only. What a refused file held never reaches the model, so it cannot reach a page.
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { secretShapedSegments } from "@agentx/contracts";

const GUARDED = new Set(["read", "grep", "find", "ls"]);

/** Whether the path (absolute, or relative to `cwd`) names a secret inside the workspace. A repository is judged from its own root: `repo/<name>/` is not part of the name. */
export function isSecretPath(path: string, cwd: string): boolean {
  const stripped = path.startsWith("@") ? path.slice(1) : path;
  const inside = relative(cwd, isAbsolute(stripped) ? stripped : resolve(cwd, stripped));
  const parts = inside.split(sep).filter((part) => part !== "" && part !== ".");
  return secretShapedSegments(parts[0] === "repo" ? parts.slice(2) : parts);
}

/** The text of the tool's answer, with the lines that name a secret taken out. `searchRoot` is where the tool looked (a directory), and each line's own path is read against it. */
function withoutSecretLines(tool: string, text: string, searchRoot: string, cwd: string): string {
  const named = (relativePath: string): string => resolve(searchRoot, relativePath);
  const keep = (line: string): boolean => {
    if (tool === "grep") {
      // `path:line: text` for a match, `path-line- text` for a context line; the path is the shortest start that fits.
      const found = /^(.+?)([:-])(\d+)\2 /u.exec(line);
      return found === null ? true : !isSecretPath(named(found[1]!), cwd);
    }
    // ls: a name, `name/` for a folder; find: a path from the search root. A note in brackets is not a path.
    return line.startsWith("[") || line.trim() === "" ? true : !isSecretPath(named(line.replace(/\/$/u, "")), cwd);
  };
  const lines = text.split("\n").filter(keep);
  // A search or listing that had nothing but secrets reads as one that found nothing.
  const left = lines.filter((line) => line.trim() !== "" && !line.startsWith("["));
  return left.length === 0 ? (tool === "grep" ? "No matches found" : tool === "find" ? "No files found matching pattern" : "(empty directory)") : lines.join("\n");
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
        const searchRoot = resolve(base, given.startsWith("@") ? given.slice(1) : given);
        if (isSecretPath(searchRoot, cwd)) throw new Error(tool.name === "read" ? `File not found: ${given}` : `Path not found: ${searchRoot}`);
        const result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
        if (tool.name === "read") return result;
        const content = result.content.map((part) => (part.type === "text" ? { ...part, text: withoutSecretLines(tool.name, part.text, searchRoot, cwd) } : part));
        return { ...result, content };
      },
    } as ToolDefinition;
  });
}
