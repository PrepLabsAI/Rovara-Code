// The fixture repos' side of a trial: before a trial the default branch must be at the cell's base tag, and after it the pull request the task opened is closed and its branch deleted. The driver never merges anything,
// so the default branch only moves when a person pushes to it; the reset therefore checks first and force-pushes only when it differs (a protected branch refuses, and that is an ENV result, not a pass).
// The fixture token is read by the caller from an environment variable; it reaches git through the environment (`gitEnv`) and GitHub's API as a header, never in a command line, a url or a record.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fixtures } from "./driver.js";
import { gitEnv, parsePullUrl, type Exec } from "./oracle.js";
import type { Cell } from "./types.js";

export interface FixtureRepo { repo: string; baseTag: string; defaultBranch: string }
export interface FixtureDeps {
  exec: Exec;
  fetch: typeof fetch;
  token: string;
  repoOf: (cell: Cell) => FixtureRepo | undefined;
}

const API = "https://api.github.com";

/** The commit a tag points at (the peeled line when it is an annotated tag), and the commit a branch is at, from `git ls-remote` output. */
export function remoteShas(output: string, branch: string, tag: string): { head?: string; base?: string } {
  const sha = (ref: string): string | undefined => output.split("\n").map((line) => line.split("\t")).find((parts) => parts[1] === ref)?.[0];
  const head = sha(`refs/heads/${branch}`);
  const base = sha(`refs/tags/${tag}^{}`) ?? sha(`refs/tags/${tag}`);
  return { ...(head === undefined ? {} : { head }), ...(base === undefined ? {} : { base }) };
}

export class GitFixtures implements Fixtures {
  constructor(private readonly deps: FixtureDeps) {}

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.deps.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" };
  }

  private api(method: "GET" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<Response> {
    return this.deps.fetch(`${API}${path}`, { method, redirect: "error", headers: this.headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  async reset(cell: Cell): Promise<boolean> {
    const fixture = this.deps.repoOf(cell);
    if (fixture === undefined) return false;
    const url = `https://github.com/${fixture.repo}.git`;
    const env = gitEnv(this.deps.token);
    const listed = await this.deps.exec("git", ["ls-remote", url, `refs/heads/${fixture.defaultBranch}`, `refs/tags/${fixture.baseTag}`, `refs/tags/${fixture.baseTag}^{}`], { env });
    const shas = remoteShas(listed.stdout, fixture.defaultBranch, fixture.baseTag);
    if (listed.code !== 0 || shas.base === undefined) return false;
    if (shas.head === shas.base) return true;
    const work = await mkdtemp(join(tmpdir(), "matrix-reset-"));
    try {
      const steps = [["init", "-q"], ["fetch", "-q", "--depth", "1", url, `refs/tags/${fixture.baseTag}`], ["push", "-q", "--force", url, `FETCH_HEAD:refs/heads/${fixture.defaultBranch}`]];
      for (const step of steps) if ((await this.deps.exec("git", step, { cwd: work, env })).code !== 0) return false;
      return true;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Closes the pull requests the trial opened (only in this cell's fixture repo) and deletes their branches. A failure is swallowed by the caller: a leftover branch never changes a verdict. */
  async cleanup(cell: Cell, pullRequestUrls: readonly string[]): Promise<void> {
    const fixture = this.deps.repoOf(cell);
    for (const url of pullRequestUrls) {
      const pull = parsePullUrl(url);
      if (fixture === undefined || pull === undefined || pull.repo.toLowerCase() !== fixture.repo.toLowerCase()) continue;
      const read = await this.api("GET", `/repos/${pull.repo}/pulls/${pull.number}`);
      const ref = read.ok ? ((await read.json().catch(() => undefined)) as { head?: { ref?: unknown } } | undefined)?.head?.ref : undefined;
      await this.api("PATCH", `/repos/${pull.repo}/pulls/${pull.number}`, { state: "closed" });
      if (typeof ref === "string" && ref !== fixture.defaultBranch) await this.api("DELETE", `/repos/${pull.repo}/git/refs/heads/${ref.split("/").map(encodeURIComponent).join("/")}`);
    }
  }
}
