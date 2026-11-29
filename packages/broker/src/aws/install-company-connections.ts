// #1612, #1659: link an install's GitHub App installations and its own Slack workspace to the install's company. Operator-run (init and upgrade), re-runnable, a preview unless
// `apply`; every write is conditional, and nothing bound to another company is touched.
//   1. GitHub: each installation the operator lists (init and upgrade read them from the GitHub App). One with no binding yet (#1650: or bound to the built-in placeholder, which is
//      no binding) is claimed for the install's company; one bound to it already is left; one bound to any other company is a conflict, never moved.
//   2. The workspace: with no binding it is bound to the install's company; bound to it already is left; bound to anything else is a conflict.
// Reports carry counts and fixed outcomes only.
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { IMPLICIT_COMPANY_ID, OrgIdSchema } from "@agentx/contracts";
import { CompanySignInStore } from "../developer/company-membership.js";
import { InstallCompanyStore } from "../developer/install-company.js";
import { GithubInstallationBindings } from "./github-credentials.js";
import { createSlackWorkspaceBindings, parseBinding, slackWorkspaceTeam, teamKey } from "./slack-workspace-binding.js";

export interface InstallConnectionsDependencies {
  documentClient: { send(command: unknown): Promise<unknown> };
  /** The State table. */
  tableName: string;
  signInTableName: string;
  now?: () => number;
}

export interface InstallConnectionsInput {
  companyId: string;
  /** The install's own Slack workspace (SlackTeamId); absent: no Slack step. */
  slackTeamId?: string;
  /** The GitHub App's installations, as GitHub lists them. */
  installations: ReadonlyArray<{ installationId: number; accountLogin: string }>;
  apply: boolean;
}

export interface InstallConnectionCounts { found: number; claimed: number; existing: number; conflicts: number }
export type WorkspaceOutcome = "none" | "existing" | "bound" | "conflict";
export interface InstallConnectionsReport {
  companyId: string;
  apply: boolean;
  githubInstallations: InstallConnectionCounts;
  slackWorkspace: WorkspaceOutcome;
  /** A read or write failed: nothing after it ran; run the step again. */
  failed: boolean;
}

type Row = Record<string, unknown>;
const BY = "operator.install_link";
const counts = (): InstallConnectionCounts => ({ found: 0, claimed: 0, existing: 0, conflicts: 0 });
const conditional = (error: unknown) => error instanceof Error && (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException");

export async function linkInstallConnections(deps: InstallConnectionsDependencies, input: InstallConnectionsInput): Promise<InstallConnectionsReport> {
  const companyId = OrgIdSchema.refine((id) => id !== IMPLICIT_COMPANY_ID).parse(input.companyId);
  const result: InstallConnectionsReport = { companyId, apply: input.apply, githubInstallations: counts(), slackWorkspace: "none", failed: false };
  try {
    const install = new InstallCompanyStore({ company: new CompanySignInStore({ documentClient: deps.documentClient, tableName: deps.signInTableName, now: deps.now ?? Date.now }),
      documentClient: deps.documentClient, tableName: deps.signInTableName, now: deps.now ?? Date.now });
    // Only ever for the install's own company, checked before anything is read or written.
    if (await install.companyId() !== companyId) throw new Error("not the install's company");
    for (const installation of input.installations) await claimInstallation(deps, companyId, installation, input.apply, result.githubInstallations);
    if (input.slackTeamId !== undefined && slackWorkspaceTeam(input.slackTeamId)) result.slackWorkspace = await bindWorkspace(deps, companyId, input.slackTeamId, input.apply);
  } catch { result.failed = true; }
  return result;
}

async function claimInstallation(deps: InstallConnectionsDependencies, companyId: string, installation: { installationId: number; accountLogin: string }, apply: boolean, into: InstallConnectionCounts): Promise<void> {
  into.found++;
  const stored = await get(deps, { pk: `GITHUB_INSTALLATION#${installation.installationId}`, sk: "BINDING" });
  // #1650: a binding to the built-in placeholder is claimable as an absent one (the claim's conditional write replaces only that).
  const binding = stored?.["companyId"] === IMPLICIT_COMPANY_ID ? undefined : stored;
  if (binding !== undefined) { into[binding["companyId"] === companyId ? "existing" : "conflicts"]++; return; }
  // A claim audit row with no binding is an earlier claim's leftover: never claim over it.
  if (stored === undefined && await get(deps, { pk: `GITHUB_INSTALLATION#${installation.installationId}`, sk: "AUDIT#CLAIM" }) !== undefined) { into.conflicts++; return; }
  if (apply) {
    try { await new GithubInstallationBindings(deps.documentClient, deps.tableName, deps.now).claimOperator(companyId, installation); }
    catch (error) { if (!conditional(error)) throw error; into.conflicts++; return; }
  }
  into.claimed++;
}

async function bindWorkspace(deps: InstallConnectionsDependencies, companyId: string, teamId: string, apply: boolean): Promise<WorkspaceOutcome> {
  const stored = await get(deps, teamKey(teamId));
  if (stored !== undefined) return parseBinding(stored).companyId === companyId ? "existing" : "conflict";
  if (!apply) return "bound";
  const bindings = createSlackWorkspaceBindings({ client: deps.documentClient, tableName: deps.tableName, ...(deps.now === undefined ? {} : { now: deps.now }) });
  await bindings.bind(companyId, teamId, BY);
  return "bound";
}

async function get(deps: InstallConnectionsDependencies, key: { pk: string; sk: string }): Promise<Row | undefined> {
  const answer = await deps.documentClient.send(new GetCommand({ TableName: deps.tableName, Key: key, ConsistentRead: true })) as { Item?: Row };
  return answer.Item;
}
