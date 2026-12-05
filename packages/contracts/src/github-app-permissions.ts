// The permissions Rovara's GitHub App asks for: ONE definition. `rovara init` builds the App's manifest from it, and the company's GitHub connection read compares what each
// installation has been granted against it to say, in plain words, which permissions an organization owner still has to approve in GitHub.
export const GITHUB_PERMISSION_LEVELS = ["read", "write", "admin"] as const;
export type GithubPermissionLevel = (typeof GITHUB_PERMISSION_LEVELS)[number];

/** What the App needs, by GitHub's permission name. A higher granted level (write for read, admin for write) satisfies a lower one. */
export const GITHUB_APP_PERMISSIONS = {
  contents: "write", pull_requests: "write", issues: "write", metadata: "read", checks: "write",
} as const satisfies Readonly<Record<string, GithubPermissionLevel>>;
export type GithubAppPermissionName = keyof typeof GITHUB_APP_PERMISSIONS;

/** A permission's name as a person reads it, and what Rovara does with it (a verb phrase that follows "so Rovara can"). */
const PERMISSION_WORDS: Readonly<Record<GithubAppPermissionName, { label: string; purpose: string }>> = {
  contents: { label: "Contents", purpose: "read and change your code" },
  pull_requests: { label: "Pull requests", purpose: "open and update pull requests" },
  issues: { label: "Issues", purpose: "comment on issues" },
  metadata: { label: "Metadata", purpose: "see which repositories it can use" },
  checks: { label: "Checks", purpose: "report check results" },
};

/**
 * An installation's granted permissions as GitHub reports them (permission name to level). Undefined whenever the answer cannot be trusted to be complete: nothing readable (every
 * installation holds at least `metadata`, so an empty answer is one that did not read, never "no permissions"), more entries than GitHub has permissions, or an entry for one of the
 * App's own permissions that is not one of the three levels (a permission that is merely unread must never be taken as missing). Other entries that are not one of the three levels are dropped.
 */
export function githubGrantedPermissions(raw: unknown): Record<string, GithubPermissionLevel> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 100) return undefined;
  const granted: Record<string, GithubPermissionLevel> = {};
  for (const [name, level] of entries) {
    if (/^[a-z_]{1,64}$/u.test(name) && GITHUB_PERMISSION_LEVELS.includes(level as GithubPermissionLevel)) granted[name] = level as GithubPermissionLevel;
    else if (Object.hasOwn(GITHUB_APP_PERMISSIONS, name)) return undefined;
  }
  return Object.keys(granted).length === 0 ? undefined : granted;
}

/** A level as GitHub's own approval page words it. */
const LEVEL_WORDS: Readonly<Record<GithubPermissionLevel, string>> = { read: "Read-only", write: "Read and write", admin: "Admin" };

const rank = (level: string | undefined): number => (level === undefined ? -1 : GITHUB_PERMISSION_LEVELS.indexOf(level as GithubPermissionLevel));

export interface GithubPermissionGaps {
  /** Each missing permission as GitHub's approval page words it ("Pull requests: Read and write"), in the App's own order. */
  missing: string[];
  /** What Rovara could not do without them, one phrase each. */
  purposes: string[];
}

/** The App's permissions an installation lacks. Undefined when its granted permissions were never recorded (nothing is guessed); an empty `missing` when it has them all. */
export function githubPermissionGaps(granted: Readonly<Record<string, string>> | undefined): GithubPermissionGaps | undefined {
  if (granted === undefined) return undefined;
  const gaps: GithubPermissionGaps = { missing: [], purposes: [] };
  for (const name of Object.keys(GITHUB_APP_PERMISSIONS) as GithubAppPermissionName[]) {
    const needed = GITHUB_APP_PERMISSIONS[name];
    if (rank(granted[name]) >= rank(needed)) continue;
    gaps.missing.push(`${PERMISSION_WORDS[name].label}: ${LEVEL_WORDS[needed]}`);
    gaps.purposes.push(PERMISSION_WORDS[name].purpose);
  }
  return gaps;
}

const sentenceList = (items: readonly string[]): string => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** The one plain sentence for an installation with missing permissions. Fixed words: nothing in it comes from GitHub or a person. */
export function githubReapproveNotice(gaps: GithubPermissionGaps, accountType: "User" | "Organization" | undefined): string {
  const who = accountType === "Organization" ? "A GitHub org owner approves them in GitHub." : "The owner of the GitHub account approves them in GitHub.";
  return `GitHub needs new permissions so Rovara can ${sentenceList(gaps.purposes)}. ${who}`;
}

/** GitHub's settings page for one installation, where its owner approves new permissions: an organization's page, or the person's own. */
export function githubInstallationSettingsUrl(installationId: number, accountLogin: string, accountType: "User" | "Organization" | undefined): string {
  return accountType === "Organization"
    ? `https://github.com/organizations/${encodeURIComponent(accountLogin)}/settings/installations/${installationId}`
    : `https://github.com/settings/installations/${installationId}`;
}
