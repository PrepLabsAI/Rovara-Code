// #1647: `GET /v1/dev/company/preapprovals`, a company's invites for a live owner or admin of it (`rovara company invites`). The route itself is
// developer-routes.ts companyPreapprovalRoute, which checks full access and the caller's live role first and passes only the company of that
// membership. The sign-in service (company-preapprovals-list) reads the company's own partition and logs the read; this module only forwards it and
// shapes the answer: the email's hash, the role, the status, the times. Never the link's secret or its hash, never who made or used it.
import { z } from "zod";
import { routeNotServed, CompanyPreapprovalListSchema, OrgIdSchema, agentXError, type CompanyPreapprovalList } from "@agentx/contracts";
import type { ChannelMembersInvokeResult } from "./developer-routes.js";

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
/** One stored pre-approval as the sign-in service lists it (CompanySignInStore.list). Other fields it carries are not read. */
const Stored = z.object({
  emailHash: Hash, role: z.enum(["admin", "member"]), status: z.enum(["live", "used", "withdrawn"]),
  expiresAt: z.number().int().positive(), createdAt: z.iso.datetime(), usedAt: z.iso.datetime().optional(),
});
const Reply = z.object({ ok: z.literal(true), preapprovals: z.array(Stored).max(100), more: z.boolean() });
/** 100 rows of a few hundred bytes each; anything larger is not a list this module reads. */
const MAX_REPLY = 262_144;
export type StoredPreapprovals = { preapprovals: Array<z.infer<typeof Stored>>; more: boolean };

/** The company's invites, through the sign-in Lambda. False: refused, unreachable or an answer that does not read. */
export function companyPreapprovalListThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (companyId: string) => Promise<StoredPreapprovals | false> {
  return async (companyId) => {
    if (!OrgIdSchema.safeParse(companyId).success) return false;
    let answer: ChannelMembersInvokeResult;
    try { answer = await invoke(Buffer.from(JSON.stringify({ kind: "company-preapprovals-list", companyId }))); } catch { return false; }
    if (answer.FunctionError !== undefined || answer.Payload === undefined || answer.Payload.byteLength > MAX_REPLY) return false;
    let reply: unknown;
    try { reply = JSON.parse(Buffer.from(answer.Payload).toString("utf8")); } catch { return false; }
    const parsed = Reply.safeParse(reply);
    return parsed.success ? { preapprovals: parsed.data.preapprovals, more: parsed.data.more } : false;
  };
}

/** What the route answers: newest first, a live invite whose time ran out shown as expired. */
export function preapprovalListView(stored: StoredPreapprovals, nowMs: number): CompanyPreapprovalList {
  const nowSeconds = Math.floor(nowMs / 1000);
  const invites = [...stored.preapprovals].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((row) => ({
    emailHash: row.emailHash, role: row.role,
    status: row.status === "live" ? (row.expiresAt > nowSeconds ? "pending" as const : "expired" as const) : row.status,
    expiresAt: new Date(row.expiresAt * 1000).toISOString(), createdAt: row.createdAt,
    ...(row.usedAt === undefined ? {} : { usedAt: row.usedAt }),
  }));
  return CompanyPreapprovalListSchema.parse({ invites, more: stored.more });
}

export const COMPANY_INVITES_UNAVAILABLE = "The company's invites could not be read just now; try again.";

/** The list for the route, once it has checked the caller's live owner or admin role in `companyId`. Absent forwarder: "not found", as the other invite routes answer without theirs. */
export async function listCompanyPreapprovals(list: ((companyId: string) => Promise<StoredPreapprovals | false>) | undefined, companyId: string, nowMs: number): Promise<CompanyPreapprovalList> {
  if (list === undefined) throw routeNotServed("not found");
  let stored: StoredPreapprovals | false;
  try { stored = await list(companyId); } catch { stored = false; }
  if (stored === false) throw agentXError("RUNTIME_UNAVAILABLE", COMPANY_INVITES_UNAVAILABLE);
  return preapprovalListView(stored, nowMs);
}
