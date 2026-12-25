// The public cohort is part of the server-issued identity. Missing settings, a member
// change or a deleted project cannot turn it back into a legacy company.
import { agentXError, change, companyScoped, when, type DocumentStore, type ProjectDefinition, type TransactItem } from "@agentx/contracts";

export const PUBLIC_COMPANY = /^org_(?:plg1|inv1)[a-z0-9]{16}$/u;
export const isPublicCompany = (company: string | undefined): boolean => typeof company === "string" && PUBLIC_COMPANY.test(company);
/** Whether public runs are switched on in an environment (the packed row PublicRuns, ROVARA_PUBLIC_RUNS): only the exact value "on". Missing, empty, unknown or unreadable means off, in every function that reads it. */
export const publicRunsOn = (env: Readonly<Record<string, string | undefined>>): boolean => env["ROVARA_PUBLIC_RUNS"] === "on";
export const PUBLIC_POOL = { pk: "SETTINGS", sk: "PUBLIC_RUNS" } as const;
export const PUBLIC_WORKERS = 5;
export const PUBLIC_PAUSED = "Public runs are paused or unavailable. Your work is saved. Try again later.";
export const PUBLIC_BACKGROUND = "Automatic work is unavailable for this workspace.";
export const PUBLIC_PROJECT_LIMIT = "This workspace supports one project with one GitHub repository.";
export const PUBLIC_ORIGINS = new Set(["app", "cli", "mcp", "slack", "linear", "jira", "github_issue", "tracker", "offer"]);
export const publicProjectKey = (company: string) => ({ pk: companyScoped(company, "PUBLIC_COMPUTE"), sk: "PROJECT" });

// Pin the canonical address as well as the name. A new revision may change setup
// commands but cannot silently replace the repository.
export function publicProjectClaim(company: string, definition: Pick<ProjectDefinition, "name" | "repositories">) {
  const repository = definition.repositories[0]?.url;
  if (definition.repositories.length !== 1 || repository === undefined || !/^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9._-]+$/iu.test(repository)) {
    throw agentXError("WORKSPACE_LIMIT", PUBLIC_PROJECT_LIMIT);
  }
  return { ...publicProjectKey(company), entityType: "PUBLIC_PROJECT", project: definition.name, repository: repository.toLowerCase().replace(/\.git$/u, "") };
}

export const publicProjectItems = (company: string, definition: Pick<ProjectDefinition, "name" | "repositories">): TransactItem[] => {
  if (!isPublicCompany(company)) return [];
  const item = publicProjectClaim(company, definition);
  return [{ kind: "put", item, condition: when.or(when.absent(), when.and(when.eq("entityType", item.entityType), when.eq("project", item.project), when.eq("repository", item.repository))) }];
};

export async function checkPublicProject(store: Pick<DocumentStore, "get">, company: string, definition: Pick<ProjectDefinition, "name" | "repositories">): Promise<void> {
  if (!isPublicCompany(company)) return;
  const claim = publicProjectClaim(company, definition);
  const row = await store.get(publicProjectKey(company));
  if (row?.["entityType"] !== claim.entityType || row["project"] !== claim.project || row["repository"] !== claim.repository) throw agentXError("WORKSPACE_LIMIT", PUBLIC_PROJECT_LIMIT);
}

type Start = "setup" | "task";
const starts = { setup: 3, task: 5 };
export const publicStartKey = (company: string, kind: Start, at: string) => ({ pk: companyScoped(company, "PUBLIC_COMPUTE"), sk: `${kind}#${at.slice(0, 10)}` });
export const dailyLimitError = (kind: Start) => agentXError("WORKSPACE_LIMIT", `This workspace allows ${starts[kind]} ${kind === "task" ? "new tasks" : "setup attempts"} per UTC day. Try again after midnight UTC.`);

// Include in the original acceptance transaction, whether it creates a task, a
// queue entry or a standalone setup check. A dequeue is never a second start.
export function publicStartItems(company: string, kind: Start, at: string): TransactItem[] {
  if (!isPublicCompany(company)) return [];
  return [
    { kind: "check", key: PUBLIC_POOL, condition: when.and(when.eq("enabled", true), when.eq("version", 1)) },
    { kind: "update", key: publicStartKey(company, kind, at), ops: [change.add("count", 1)],
      condition: when.or(when.absent(), when.and(when.gte("count", 0), when.lt("count", starts[kind]))) },
  ];
}

export async function checkStartRoom(store: Pick<DocumentStore, "get">, company: string, kind: Start, at: string): Promise<void> {
  if (!isPublicCompany(company)) return;
  const row = await store.get(publicStartKey(company, kind, at));
  if (row !== undefined && (!Number.isSafeInteger(row["count"]) || Number(row["count"]) < 0 || Number(row["count"]) >= starts[kind])) throw dailyLimitError(kind);
}
