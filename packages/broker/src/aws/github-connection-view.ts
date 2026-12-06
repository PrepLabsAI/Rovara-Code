// The company's GitHub connection read (GET /v1/dev/company/github), as a person sees it. Pure: the route reads the rows and the names, this decides what each viewer is told.
//
//   - Every member sees each installation's account name, status, type, when it was connected and who connected it (a person's name only while still in the company).
//   - Only a company owner or admin (who can fix a connection) is also given the installation's id, the operator records (an installation bound by the install's operator), and, for an
//     active installation whose recorded permissions lack some that Rovara needs now, `reapprove` (one plain sentence), `missing` (each as "Pull requests: Read and write") and `reapproveUrl`
//     (GitHub's settings page for that installation, where its owner approves them). The same three also stand at the top for the first installation that needs them.
//   - The permissions are the stored snapshot (GithubInstallationBindings.recordPermissions): this read makes no GitHub call. An installation with no snapshot says nothing.
import { githubInstallationSettingsUrl, githubPermissionGaps, githubReapproveNotice, type GithubPermissionLevel } from "@agentx/contracts";
import type { InstallationState } from "./github-credentials.js";

export interface GithubConnectionRow {
  installationId: number; accountLogin: string; state: InstallationState; accountType?: "User" | "Organization" | undefined;
  boundAt: string; boundBy: string; permissions?: Readonly<Record<string, GithubPermissionLevel>> | undefined;
}

export interface GithubReapproveFields { reapprove: string; missing: string[]; reapproveUrl: string }

const PERSON = /^[a-f0-9]{64}$/;

/** The fields saying which permissions the installation still lacks; none for an installation that is not active, has no recorded permissions or has them all. */
export function githubReapproveFields(row: GithubConnectionRow): GithubReapproveFields | undefined {
  if (row.state !== "active") return undefined;
  const gaps = githubPermissionGaps(row.permissions);
  if (gaps === undefined || gaps.missing.length === 0) return undefined;
  return { reapprove: githubReapproveNotice(gaps, row.accountType), missing: gaps.missing, reapproveUrl: githubInstallationSettingsUrl(row.installationId, row.accountLogin, row.accountType) };
}

function connectedBy(row: GithubConnectionRow, names: ReadonlyMap<string, string>, mayFix: boolean): Record<string, unknown> {
  if (PERSON.test(row.boundBy)) return { connectedBy: { kind: "person" as const, personId: row.boundBy, ...(names.has(row.boundBy) ? { name: names.get(row.boundBy)! } : {}) } };
  return mayFix ? { connectedBy: { kind: "operator" as const } } : {};
}

function installationView(row: GithubConnectionRow, names: ReadonlyMap<string, string>, mayFix: boolean): Record<string, unknown> {
  return {
    ...(mayFix ? { installationId: row.installationId } : {}), accountLogin: row.accountLogin, status: row.state,
    ...(row.accountType === undefined ? {} : { accountType: row.accountType }), connectedAt: row.boundAt,
    ...connectedBy(row, names, mayFix), ...(mayFix ? githubReapproveFields(row) : {}),
  };
}

/** The answer: the installations as this viewer may see them, and (for one who can fix a connection) the first one's missing-permission fields at the top. */
export function githubConnectionsView(rows: readonly GithubConnectionRow[], names: ReadonlyMap<string, string>, mayFix: boolean): Record<string, unknown> {
  const first = mayFix ? rows.map(githubReapproveFields).find((fields) => fields !== undefined) : undefined;
  return { ...(first ?? {}), installations: rows.map((row) => installationView(row, names, mayFix)) };
}
