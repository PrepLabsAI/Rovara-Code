// The scan of ONE repository of a project, over its code host (SCAN): pins the default branch head, lists the tree (one request), reads files at that commit through the bounded reader, and runs the pure scan under
// the thread guard (packages/environment). A result that read the whole repository is memoised by (project, repository address, commit, scanner version) for 7 days, so the route, the session's start and SAVE's
// check get the same answer by construction; only this file writes that row. A host that cannot answer is `unavailable`, a cut tree listing is `partial`: neither guesses a command.
import { createHash } from "node:crypto";
import { INDEX_EXPIRY_ATTRIBUTE, type CodeHost, type DocumentStore, type HostScope, type OrgId } from "@agentx/contracts";
import { boundedReader, emptyScan, scanGuarded, SCANNER_VERSION, type ThreadEntry } from "@agentx/environment";
import { environmentScanKey } from "./store.js";
import { SCAN_WORDS, ScanRepoSchema, type ScanRepo } from "@preplabsai/rovara-code-api";

const COMMIT = /^[a-f0-9]{40,64}$/u;
export const SCAN_MEMO_SECONDS = 7 * 86_400;
const FILE_MAX_BYTES = 256 * 1024;
const HOST_TIMEOUT_MS = 8_000;

/** What the scan needs of a repository: its name in the project, its address and default branch, and its code host (the tree listing is optional on the port: a host without it is `unavailable`). */
export interface ScanRepositoryHandle {
  name: string;
  defaultBranch: string;
  repository: { url: string };
  scope: HostScope;
  host: Pick<CodeHost, "baseBranchHead" | "fileAtRevision"> & Partial<Pick<CodeHost, "repositoryTree">>;
}

export interface ScanDeps {
  store: Pick<DocumentStore, "get" | "put">;
  orgId: OrgId;
  project: string;
  now: () => number;
  /** The thread entry (a test or a laptop passes one; the broker finds its own). */
  entry?: ThreadEntry | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

const memoKey = (deps: Pick<ScanDeps, "orgId" | "project">, url: string, commit: string) => environmentScanKey(deps.orgId, deps.project, createHash("sha256").update(url).digest("hex").slice(0, 16), commit, SCANNER_VERSION);

export async function scanRepositoryOf(deps: ScanDeps, handle: ScanRepositoryHandle): Promise<ScanRepo> {
  const input = { repo: handle.name, commit: "" };
  let commit: string;
  try {
    commit = await handle.host.baseBranchHead(handle.repository, handle.defaultBranch, handle.scope);
  } catch {
    return emptyScan(input, "unavailable", SCAN_WORDS.unavailable);
  }
  if (!COMMIT.test(commit)) return emptyScan(input, "unavailable", SCAN_WORDS.unavailable);
  const key = memoKey(deps, handle.repository.url, commit);
  try {
    const memo = await deps.store.get(key);
    const expires = memo?.[INDEX_EXPIRY_ATTRIBUTE];
    if (memo !== undefined && typeof expires === "number" && expires * 1000 > deps.now()) {
      const read = ScanRepoSchema.safeParse(memo["scan"]);
      // The memo is the same scan by construction; its repository NAME is the project's own, so a repository renamed since reads under its new name.
      if (read.success && read.data.state === "read" && read.data.scannerVersion === SCANNER_VERSION) return { ...read.data, repo: handle.name };
    }
  } catch { /* an unreadable memo is a miss */ }
  if (handle.host.repositoryTree === undefined) return emptyScan({ ...input, commit }, "unavailable", SCAN_WORDS.unavailable);
  let tree;
  try {
    tree = await handle.host.repositoryTree(handle.repository, commit, handle.scope, { timeoutMs: HOST_TIMEOUT_MS });
  } catch {
    return emptyScan({ ...input, commit }, "unavailable", SCAN_WORDS.unavailable);
  }
  // Files only: a symbolic link or a submodule is never read.
  const paths = tree.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
  const bounded = boundedReader(paths, (path) => handle.host.fileAtRevision(handle.repository, path, commit, handle.scope, { maxBytes: FILE_MAX_BYTES, timeoutMs: HOST_TIMEOUT_MS }));
  const reader = tree.complete ? bounded.reader : { ...bounded.reader, truncated: true };
  const scan = await scanGuarded(reader, { repo: handle.name, commit }, deps.entry === undefined ? {} : { entry: deps.entry });
  if (scan.state === "unavailable") deps.log?.({ event: "environment_scan.guard_unavailable" });
  if (scan.state === "read") {
    try {
      await deps.store.put({ item: { ...key, entityType: "ENV_SCAN", orgId: deps.orgId, project: deps.project, scan: JSON.parse(JSON.stringify(scan)) as never, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(deps.now() / 1000) + SCAN_MEMO_SECONDS } });
    } catch { /* a memo that cannot be written is only a miss next time */ }
  }
  return scan;
}
