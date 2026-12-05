// The company's three connected-app status reads (Slack, Linear, GitHub) as a client reads them (Code API 1.32). Each says whenever the connected app is missing a permission Rovara needs:
//   - `reapprove`: one plain sentence, fixed words (nothing in it comes from the app or a person);
//   - `missing`: the permissions it lacks, as a person reads them ("Pull requests: Read and write");
//   - `reapproveUrl`: where the permissions are approved. GitHub always gives it with `reapprove` (the installation's own GitHub settings page); Slack and Linear are fixed again from Rovara
//     (add Rovara to Slack again, reconnect Linear) and give none.
// Only a company owner or admin, who can fix a connection, is told, by all three (Slack's granted `scopes` too); Code decides it from the live role. GitHub's installation ids, and the records of an installation bound by the install's
// operator, are likewise given only to an owner or admin; any member still sees the account name and status. Readers are tolerant (unknown members pass through). This package imports nothing of Code's.
import { z } from "zod";

const Missing = z.string().min(1).max(200);
/** The three members every provider's status read may carry. */
const permissionGapFields = {
  reapprove: z.string().min(1).max(1000).optional().catch(undefined),
  missing: z.array(Missing).max(50).optional().catch(undefined),
  reapproveUrl: z.string().min(1).max(500).optional().catch(undefined),
};
export const CompanyPermissionGapSchema = z.object(permissionGapFields);
export type CompanyPermissionGap = z.infer<typeof CompanyPermissionGapSchema>;

/** The company's Slack workspace (null when none). */
export const CompanySlackReadSchema = z.object({
  workspace: z.object({ teamId: z.string(), teamName: z.string().optional().catch(undefined), state: z.enum(["connected", "disconnected"]).optional().catch(undefined), ...permissionGapFields }).passthrough().nullable(),
}).passthrough();
export type CompanySlackRead = z.infer<typeof CompanySlackReadSchema>;

/** The company's Linear connection: its status, and the permission gap fields at the top. */
export const CompanyLinearReadSchema = z.object({
  status: z.enum(["connected", "needs_reconnect", "disconnected"]),
  workspace: z.object({ id: z.string(), name: z.string() }).passthrough().optional().catch(undefined),
  ...permissionGapFields,
}).passthrough();
export type CompanyLinearRead = z.infer<typeof CompanyLinearReadSchema>;

/** One GitHub installation. `installationId` and an operator's `connectedBy` are present only for a company owner or admin; `reapproveUrl` is present whenever `reapprove` is. */
export const CompanyGithubInstallationSchema = z.object({
  installationId: z.number().int().positive().optional().catch(undefined),
  accountLogin: z.string(),
  status: z.enum(["active", "suspended", "uninstalled"]).optional().catch(undefined),
  accountType: z.enum(["User", "Organization"]).optional().catch(undefined),
  connectedAt: z.string().optional().catch(undefined),
  ...permissionGapFields,
}).passthrough().refine((row) => row.reapprove === undefined || row.reapproveUrl !== undefined, "reapproveUrl is given whenever reapprove is");

/** The company's GitHub installations, and the first one that is missing permissions as the gap fields at the top. */
export const CompanyGithubReadSchema = z.object({
  installations: z.array(CompanyGithubInstallationSchema),
  ...permissionGapFields,
}).passthrough().refine((row) => row.reapprove === undefined || row.reapproveUrl !== undefined, "reapproveUrl is given whenever reapprove is");
export type CompanyGithubRead = z.infer<typeof CompanyGithubReadSchema>;

export const COMPANY_SLACK_EXAMPLE: CompanySlackRead = {
  workspace: { teamId: "T0EXAMPLE", teamName: "Example", state: "connected", reapprove: "Rovara now asks Slack for permissions this workspace has not approved. Until then Rovara works with the permissions it has. A company owner or admin can add Rovara to Slack again to approve them.", missing: ["Write plans to Slack canvases"] },
};
export const COMPANY_LINEAR_EXAMPLE: CompanyLinearRead = {
  status: "connected", workspace: { id: "00000000-0000-4000-8000-000000000001", name: "Example" },
  reapprove: "Rovara now asks Linear for permissions this workspace has not approved. A company owner or admin can reconnect Linear in Company settings, Connections to approve them. Until then Rovara works with the permissions it has.",
  missing: ["Be assigned issues"],
};
const GITHUB_EXAMPLE_GAP = {
  reapprove: "GitHub needs new permissions so Rovara can open and update pull requests. A GitHub org owner approves them in GitHub.",
  missing: ["Pull requests: Read and write"], reapproveUrl: "https://github.com/organizations/example/settings/installations/101",
};
export const COMPANY_GITHUB_EXAMPLE: CompanyGithubRead = {
  ...GITHUB_EXAMPLE_GAP,
  installations: [{ installationId: 101, accountLogin: "example", status: "active", accountType: "Organization", connectedAt: "2026-12-05T00:00:00.000Z", ...GITHUB_EXAMPLE_GAP }],
};
